import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rpcPeer } from '../enginePort.mts'
import { directoryLeases, localDirectoryTarget, type DirectoryReply } from '../terminalDirectories.mts'

test('terminal directories / cloned engine replies preserve identity-bound cleanup and keep handles private', async () => {
  const removed: string[] = []
  const targets = directoryLeases(async (id, call) =>
    call === 'project'
      ? id
      : call === 'completed'
        ? { cwd: id, preview: false }
        : {
            cwd: id,
            preview: true,
            dispose: async () => {
              removed.push(id)
            },
          }
  )
  type Ops = { get: [string, string]; release: [string] }
  let engine: ReturnType<typeof rpcPeer<Ops>>
  const desktop = rpcPeer((frame) => void engine.receive(structuredClone(frame)), {})
  engine = rpcPeer<Ops>((frame) => void desktop.receive(structuredClone(frame)), {
    get: ([id, call], signal) => targets.open(id, call, signal),
    release: ([key]) => targets.release(key),
  })
  const get = (id: string, call = 'active') => desktop.call<DirectoryReply>('get', [id, call])
  const release = (key: string) => desktop.call<void>('release', [key])
  try {
    assert.equal(await get('project', 'project'), 'project')
    assert.deepEqual(await get('stable', 'completed'), { cwd: 'stable', preview: false })
    const a = await get('view-a'),
      b = await get('view-b')
    assert.ok(typeof a !== 'string' && a.preview && typeof b !== 'string' && b.preview)
    assert.notEqual(a.lease, b.lease)
    assert.deepEqual(Object.keys(a).sort(), ['cwd', 'lease', 'preview'])
    const target = localDirectoryTarget(a, release)
    assert.ok(typeof target !== 'string' && target.dispose)
    assert.ok(!('lease' in target))
    await release('view-b')
    assert.deepEqual(removed, [])
    await Promise.all([target.dispose(), target.dispose(), release(a.lease)])
    assert.deepEqual(removed, ['view-a'])
    await targets.close()
    await release(b.lease)
    assert.deepEqual(removed, ['view-a', 'view-b'])
    await assert.rejects(get('late'))
  } finally {
    await targets.close()
    desktop.close()
    engine.close()
  }
})

test('terminal directories / cancellation and shutdown during creation release late previews exactly once', async () => {
  for (const cause of ['close', 'abort']) {
    let cleaned = 0
    const gate = Promise.withResolvers<void>()
    const targets = directoryLeases(async () => {
      await gate.promise
      return {
        cwd: 'temp',
        preview: true,
        async dispose() {
          cleaned++
        },
      }
    })
    const control = new AbortController()
    const attempt = targets.open('task', 'call', control.signal)
    const closing = cause === 'close' ? targets.close() : control.abort()
    gate.resolve()
    await assert.rejects(attempt)
    await closing
    await targets.close()
    assert.equal(cleaned, 1)
  }
})

test('terminal directories / shutdown waits for an in-progress removal and ignores stale engine tokens', async () => {
  const gate = Promise.withResolvers<void>()
  let count = 0
  const resolve = async () => ({
    cwd: 'temp',
    preview: true,
    async dispose() {
      await gate.promise
      count++
    },
  })
  const a = directoryLeases(resolve),
    b = directoryLeases(resolve)
  const signal = new AbortController().signal
  const first = await a.open('task', 'call', signal)
  const second = await b.open('task', 'call', signal)
  assert.ok(typeof first !== 'string' && first.preview && typeof second !== 'string' && second.preview)
  await b.release(first.lease)
  const removing = a.release(first.lease)
  let stopped = false
  const shutdown = a.close().then(() => {
    stopped = true
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(stopped, false)
  gate.resolve()
  await Promise.all([removing, shutdown])
  assert.equal(count, 1)
  await b.close()
  assert.equal(count, 2)
})
