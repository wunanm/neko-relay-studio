import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { desktopChannels, desktopInvoke, desktopPush } from '../../packages/protocol/index.mts'
import { rpcDeadline, rpcPeer } from '../enginePort.mts'
import { engineEnvironment, offlinePage, recoveryPolicy } from '../engineRecovery.mts'

test('every preload invoke is validated before dispatch and before returning private data', async () => {
  const preload = await readFile(new URL('../preload.cts', import.meta.url), 'utf8')
  const names = [...preload.matchAll(/ipcRenderer\.invoke\('desktop:(\w+)'/g)].map((m) => m[1])
  assert.deepEqual(names.sort(), [...desktopChannels].sort())
  let called = false
  for (const channel of [
    'maintenance',
    'extensions',
    'phone',
    'members',
    'project',
    'terminalPosition',
    'terminal',
    'inspectElement',
    'releasePicker',
    'pickElement',
    'pickDirectory',
    'openExternal',
    'previewDocument',
  ] as const) {
    await assert.rejects(
      desktopInvoke(channel, { invalid: true }, () => {
        called = true
      })
    )
  }
  assert.equal(called, false)
  await assert.rejects(
    desktopInvoke('members', { action: 'permit', task: {}, bindings: 'invalid' }, () => {
      called = true
    })
  )
  assert.equal(called, false)
  const visible = { members: [], done: false, encryption: false, unreadable: false }
  assert.deepEqual(
    await desktopInvoke('members', { action: 'list' }, () => ({ ...visible, secret: 'redacted' })),
    visible
  )
  assert.deepEqual(await desktopInvoke('project', { action: 'catalog', root: 'repo' }, () => []), [])
  assert.deepEqual(await desktopInvoke('extensions', { op: 'list' }, () => ({ items: [] })), { items: [] })
  assert.equal(await desktopInvoke('pickDirectory', undefined, () => null), null)
  await assert.rejects(desktopInvoke('previewDocument', '<!doctype html>', () => 'https://example.invalid'))
  await assert.rejects(desktopInvoke('phone', { action: 'status' }, () => ({ cooldown: false })))
  await assert.rejects(desktopInvoke('project', { action: 'inspect', root: 'repo' }, () => ({})))
  assert.deepEqual(desktopPush('phoneChanged', { cooldown: 0, token: 'redacted' }), { cooldown: 0 })
  assert.deepEqual(desktopPush('terminalOutput', { id: 't', seq: 1, chunk: '好' }), {
    id: 't',
    seq: 1,
    chunk: '好',
  })
  assert.throws(() => desktopPush('terminalOutput', { id: 't', seq: 0, chunk: 1 }))
  assert.throws(() => desktopPush('previewFailed', {}))
  assert.throws(() => desktopPush('maintenanceChanged', { version: 'unknown' }))
})

test('engine loss invalidates inflight calls, never replays writes and restarts once per app session', async () => {
  const policy = recoveryPolicy()
  const first = policy.begin()
  const requests: unknown[] = []
  let writes = 0
  const port = rpcPeer<{ approve: [] }>((frame) => requests.push(frame), {
    approve: () => {
      writes++
    },
  })
  const approval = port.call('approve')
  port.close()
  await assert.rejects(approval)
  assert.equal(policy.lost(first), 'restart')
  assert.equal(policy.lost(first), 'ignore')
  await assert.rejects(port.call('approve'))
  assert.equal(requests.length, 1)
  const second = policy.begin()
  assert.equal(policy.lost(first), 'ignore')
  assert.ok(policy.available(second))
  assert.equal(policy.lost(second), 'protect')
  assert.equal(policy.lost(second), 'ignore')
  assert.equal(policy.available(second), false)
  await port.receive({ method: 'approve', id: 1, args: [] })
  assert.equal(writes, 0)
  for (const page of [offlinePage(false), offlinePage(true)]) {
    const html = decodeURIComponent(page)
    assert.match(html, /default-src 'none'/)
    assert.doesNotMatch(html, /<script|href=|https?:/i)
  }
})

test('studio window / protect scripts, isolate previews and require confirmation before leaving', async () => {
  const main = await readFile(new URL('../main.mts', import.meta.url), 'utf8')
  assert.match(main, /onHeadersReceived|installStudioPolicy/)
  assert.match(main, /confirmExternal/)
  assert.doesNotMatch(main, /await shell\.openExternal\(url\.href\)/)
})

test('engine restart / session credentials are captured before any engine launch', async () => {
  const launch: NodeJS.ProcessEnv = { NEKO_WEBHOOKS: 'a', NEKO_WORKER_TOKEN: 'b', NEKO_AGY_ENABLED: '0' }
  const env = engineEnvironment(launch)
  assert.deepEqual(launch, { NEKO_AGY_ENABLED: '0' })
  const original = env()
  delete original.NEKO_WORKER_TOKEN
  assert.equal(env().NEKO_WORKER_TOKEN, 'b')
  assert.equal(env().NEKO_WEBHOOKS, 'a')
  assert.equal(env().NEKO_AGY_ENABLED, '0')
  assert.equal(env().NEKO_CODEX_ENABLED, '1')
})

test('private port bounds calls without a caller deadline and ignores late approvals', async () => {
  const frames: unknown[] = []
  const peer = rpcPeer((frame) => frames.push(frame), {}, 15)
  const timer = setTimeout(() => peer.close(), 500)
  try {
    await assert.rejects(peer.call('approve'), { name: 'TimeoutError' })
    await peer.receive({ reply: 1, result: true })
    assert.deepEqual(frames, [{ id: 1, method: 'approve', args: [] }, { cancel: 1 }])
    const abort = new AbortController()
    abort.abort()
    await assert.rejects(peer.call('approve', [], abort.signal), { name: 'AbortError' })
    assert.equal(frames.length, 2)
    await assert.rejects(peer.call('approve', [], new AbortController().signal), { name: 'TimeoutError' })
    assert.deepEqual(frames.at(-1), { cancel: 3 })
  } finally {
    clearTimeout(timer)
    peer.close()
  }
})

test('safe reconnect requires explicit consent after a protected exit', async () => {
  const policy = recoveryPolicy()
  assert.equal(policy.lost(policy.begin()), 'restart')
  const generation = policy.begin()
  assert.equal(policy.lost(generation), 'protect')
  assert.equal(policy.reconnect(generation, false), false)
  assert.equal(policy.available(generation), false)
  assert.equal(policy.reconnect(generation, true), true)
  assert.equal(policy.reconnect(generation, true), false)
  assert.equal(policy.available(generation), false)
  const next = policy.begin()
  assert.equal(policy.lost(next), 'protect')
  assert.equal(policy.reconnect(generation, true), false)
})

test('heartbeat tolerates transient failures, notifies once, and never restarts or replays', async (t) => {
  const { watchHeartbeat } = await import('../engineRecovery.mts')
  t.mock.timers.enable({ apis: ['setInterval'] })
  let notices = 0,
    ticks = 0,
    healthy = false
  const stop = watchHeartbeat(
    async (signal) => {
      signal.throwIfAborted()
      ticks++
      if (!healthy) throw Error('transient')
    },
    () => {
      notices++
    }
  )
  async function tick() {
    t.mock.timers.tick(5000)
    await Promise.resolve()
  }
  t.mock.timers.tick(4999)
  assert.equal(ticks, 0)
  await tick()
  await tick()
  assert.equal(notices, 0)
  await tick()
  await tick()
  assert.equal(notices, 1)
  healthy = true
  await tick()
  healthy = false
  for (let i = 0; i < 3; i++) await tick()
  assert.equal(notices, 2)
  stop()
  await tick()
  assert.equal(ticks, 8)
})

test('Python preparation deadline leaves room for 300 second backend cancellation', () => {
  assert.ok(rpcDeadline('project', [{ action: 'preparePython' }]) > 300_000)
  assert.equal(rpcDeadline('project', [{ action: 'inspect' }]), 180_000)
  assert.equal(rpcDeadline('phone', []), 180_000)
})
