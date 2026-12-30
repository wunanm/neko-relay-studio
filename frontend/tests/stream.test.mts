import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/channels/stream.ts', import.meta.url))],
  bundle: true,
  write: false,
  format: 'cjs',
  plugins: [
    {
      name: 'isolated-api',
      setup(builder) {
        builder.onResolve({ filter: /services\/api$/ }, () => ({ path: 'mock', namespace: 'fixture' }))
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: "export const relayApi={apiBase:''}",
        }))
      },
    },
  ],
})
const channel = {
  id: 'private',
  revision: 1,
  kind: 'direct',
  members: [{ id: 'worker', key: 'test-model' }],
}
const snapshot = { channel, messages: [], receipts: [], activity: [{ key: 'req' }] }
type Snapshot = { activity: { partial: string }[]; messages: { text: string }[]; receipts: unknown[] }
function observe() {
  let source: { closed: boolean; onmessage?: (event: { data: string }) => void }
  const timers = new Map<number, { fn: () => void; delay: number }>()
  const pauses: boolean[] = []
  function tick() {
    const first = timers.entries().next().value
    assert(first)
    timers.delete(first[0])
    first[1].fn()
    return first[1].delay
  }
  let seq = 0
  const frames = new Map(),
    updates: Snapshot[] = []
  const module: {
    exports: {
      watchRoom?: (
        id: string,
        receive: (room: Snapshot) => void,
        disconnect: (paused?: boolean) => void
      ) => () => void
    }
  } = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module,
    window: {
      setTimeout(fn: () => void, delay: number) {
        timers.set(++seq, { fn, delay })
        return seq
      },
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
    EventSource: class {
      closed = false
      constructor() {
        source = this
      }
      close() {
        this.closed = true
      }
    },
    requestAnimationFrame(callback: FrameRequestCallback) {
      frames.set(++seq, callback)
      return seq
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id)
    },
  })
  assert.ok(module.exports.watchRoom)
  const stop = module.exports.watchRoom(
    'private',
    (room) => updates.push(room),
    (paused) => {
      pauses.push(!!paused)
    }
  )
  const send = (frame: object) => {
    assert(source.onmessage)
    source.onmessage({ data: JSON.stringify(frame) })
  }
  const chunk = (offset: number, text: string) =>
    send({ chunk: { key: 'req', offset, text }, activity: [{ key: 'req' }] })
  const paint = () => {
    for (const [id, callback] of frames) {
      frames.delete(id)
      callback()
    }
  }
  send({ snapshot })
  return { ticks: timers, pauses, tick, updates, frames, paint, send, stop, chunk, stream: () => source }
}
test('a burst paints once without losing offsets and a final receipt takes priority', () => {
  const { updates, frames, paint, send, stop, chunk } = observe()
  for (let i = 0; i < 100; i++) chunk(i, '喵')
  assert.equal(frames.size, 1)
  assert.equal(updates.length, 1)
  paint()
  assert.equal(updates.at(-1)?.activity[0].partial, '喵'.repeat(100))
  chunk(100, '~')
  send({
    activity: [],
    messages: [{ id: 'reply', kind: 'reply', text: '喵~' }],
    receipts: [{ messageId: 'reply' }],
  })
  assert.equal(updates.at(-1)?.messages[0].text, '喵~')
  assert.equal(updates.at(-1)?.receipts.length, 1)
  paint()
  assert.equal(updates.length, 3)
  stop()
})
test('a frame gap or closing a private room cannot paint stale text', () => {
  const { updates, frames, paint, send, stop, chunk, stream, tick } = observe()
  const first = stream()
  chunk(0, 'a')
  chunk(2, 'b')
  assert.equal(first.closed, true)
  assert.equal(first, stream())
  assert(tick() >= 1000)
  assert.notEqual(first, stream())
  assert.equal(frames.size, 0)
  send({ snapshot })
  chunk(0, 'c')
  stop()
  paint()
  assert.equal(updates.length, 2)
  assert.equal(stream().closed, true)
})
test('an incomplete snapshot or reply is rejected before updating the active room', () => {
  const { updates, frames, send, stop, chunk, stream, tick } = observe()
  const first = stream()
  chunk(0, 'pending')
  send({ snapshot: { messages: [], receipts: [], activity: [] } })
  assert.equal(first.closed, true)
  assert.equal(frames.size, 0)
  assert.equal(updates.length, 1)
  tick()
  const second = stream()
  send({ snapshot })
  send({ activity: [], messages: [{ id: 'reply', text: 'missing kind' }] })
  assert.equal(second.closed, true)
  assert.equal(updates.length, 2)
  stop()
})

test('invalidations retry with bounded jitter, pause after five errors and cancel timers on cleanup', () => {
  const { ticks, pauses, tick, send, stop } = observe()
  for (let i = 0; i < 5; i++) {
    send({ invalidate: true })
    if (i < 4) {
      const delay = tick()
      assert(delay >= 1000 * 2 ** i && delay < 1000 * 2 ** i + 500)
    }
  }
  assert.deepEqual(pauses, [false, false, false, false, true])
  assert.equal(ticks.size, 0)
  stop()
  const other = observe()
  other.send({ invalidate: true })
  other.stop()
  assert.equal(other.ticks.size, 0)
})
