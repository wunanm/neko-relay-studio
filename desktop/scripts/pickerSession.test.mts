import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pickerSession } from '../pickerSession.mts'
import { shellArguments } from '../terminals.mts'

function setup() {
  let attached = false,
    attach = 0,
    detach = 0,
    targets = 0
  const inspector = Object.assign(new EventEmitter(), {
    attach() {
      attached = true
      attach++
    },
    isAttached: () => attached,
    detach() {
      attached = false
      detach++
      inspector.emit('detach')
    },
    async sendCommand(method: string) {
      if (method === 'Target.attachToTarget') targets++
      await delay(1)
      return { sessionId: 'subframe' }
    },
  })
  const surface = Object.assign(new EventEmitter(), { debugger: inspector, isDestroyed: () => false })
  return {
    wc: surface as unknown as Electron.WebContents,
    surface,
    inspector,
    counts: () => [attach, detach, targets],
  }
}
test('hover reuses its own attachment and child session, never a stale execution context', async () => {
  const { wc, counts, surface } = setup()
  const lease = pickerSession(wc, 'preview')
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      lease.refresh()
      assert.equal(await lease.frame('same'), 'subframe')
    })
  )
  assert.deepEqual(counts(), [1, 0, 1])
  assert.throws(() => lease.frame('changed'), /位置已变化/)
  lease.dispose()
  assert.deepEqual(counts(), [1, 1, 1])
  assert.equal(surface.listenerCount('destroyed'), 0)
})
test('cancel, reload and renderer loss invalidate in-flight evaluation, DevTools stays attached', async () => {
  for (const reason of ['cancel', 'did-start-loading', 'destroyed', 'render-process-gone']) {
    const { wc, inspector, surface, counts } = setup()
    const lease = pickerSession(wc, 'preview')
    const pending = lease.send('DOM.getDocument')
    if (reason === 'cancel') lease.dispose()
    else surface.emit(reason)
    await assert.rejects(pending, /已结束/)
    inspector.attach()
    lease.dispose()
    assert.throws(() => pickerSession(wc, 'other'), /正在使用/)
    assert.deepEqual(counts(), [2, 1, 0])
  }
})
test('idle picker releases the debugger and detached sessions lose ownership', async () => {
  const { wc, counts, inspector } = setup()
  const lease = pickerSession(wc, 'preview', 5)
  await delay(30)
  assert.equal(lease.live, false)
  const next = pickerSession(wc, 'next')
  inspector.detach()
  inspector.attach()
  next.dispose()
  assert.deepEqual(counts(), [3, 2, 0])
})
test('login shell profiles are opt in on Windows, bash and zsh', () => {
  assert.deepEqual(shellArguments('pwsh.exe', true, false), ['-NoLogo', '-NoProfile'])
  assert.deepEqual(shellArguments('pwsh.exe', true, true), ['-NoLogo'])
  assert.deepEqual(shellArguments('/bin/bash', false, false), ['--noprofile', '--norc'])
  assert.deepEqual(shellArguments('/bin/zsh', false, false), ['-f'])
  assert.deepEqual(shellArguments('/bin/zsh', false, true), ['-l'])
})
