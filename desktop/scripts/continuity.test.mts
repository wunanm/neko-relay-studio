import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { appendTerminal } from '../../backend/src/orchestration/nativeConsole.mjs'
const { build } = createRequire(new URL('../../frontend/package.json', import.meta.url))('esbuild')
const bundled = await build({
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  entryPoints: [fileURLToPath(new URL('../../frontend/src/services/observation.ts', import.meta.url))],
})
const { recent, collect, laneKey, snapshotPump, observationStream } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`
)
test('12 members / six hours of events in short bursts, snapshots converge after drops', () => {
  const control = Array.from({ length: 12 }, () => [])
  let lanes = new Map()
  for (let seq = 1; seq <= 21600; seq += 60) {
    const batch = []
    for (const [i, tail] of control.entries()) {
      for (let j = 0; j < 60; j++) {
        const row = {
          seq: seq + j,
          at: new Date((seq + j) * 1000).toISOString(),
          channel: 'message',
          text: `m${i} ${'x'.repeat(i * 24)}`,
        }
        appendTerminal(tail, row)
        if ((seq + j) % 13 === 0) continue
        const packet = { agentId: `a${i}`, invocationId: `i${i}`, nodeId: `n${i}`, workspaceId: `w${i}`, row }
        batch.push(packet)
        if (j % 3 === 0) batch.push(packet)
      }
    }
    lanes = collect(lanes, batch.reverse())
    assert.equal(lanes.size, 12)
    for (const [i, tail] of control.entries()) {
      const lane = lanes.get(laneKey(`i${i}`, `a${i}`, `n${i}`, `w${i}`))
      assert(
        lane.every(
          (r: { text: string; seq: number }, j: number) =>
            r.text.startsWith(`m${i} `) && (!j || r.seq > lane[j - 1].seq)
        )
      )
      assert.deepEqual(recent([...tail, ...lane]), tail)
    }
  }
  const extra = Array.from({ length: 400 }, (_, i) => ({
    invocationId: `old${i}`,
    row: { seq: 1, text: 'ok' },
  }))
  assert.equal(collect(lanes, extra).size, 32)
})

function clock(t: import('node:test').TestContext) {
  let tick = 0,
    id = 0
  const pending = new Map()
  const win = Object.assign(new EventTarget(), {
    setTimeout(fn: () => void, delay: number) {
      pending.set(++id, { fn, due: tick + delay })
      return id
    },
    clearTimeout(id: number) {
      pending.delete(id)
    },
  })
  for (const key of ['window', 'EventSource']) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key)
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true })
  return {
    win,
    pending,
    advance(ms: number) {
      const end = tick + ms
      for (;;) {
        const next = [...pending].sort((a, b) => a[1].due - b[1].due)[0]
        if (!next || next[1].due > end) break
        tick = next[1].due
        pending.delete(next[0])
        next[1].fn()
      }
      tick = end
    },
  }
}
test('heartbeat, silent socket, 100 disconnects, bounded timers, late open and teardown', (t) => {
  const { win, advance, pending } = clock(t)
  const sources: TestSource[] = [],
    states: Array<boolean> = []
  class TestSource extends EventTarget {
    closed = false
    constructor() {
      super()
      sources.push(this)
    }
    close() {
      this.closed = true
    }
    emit(type: string) {
      this.dispatchEvent(new Event(type))
    }
  }
  Object.defineProperty(globalThis, 'EventSource', { value: TestSource, configurable: true })
  const close = observationStream(
    'unit',
    () => {},
    (s: boolean) => states.push(s)
  )
  sources[0].emit('open')
  for (let i = 0; i < 1440; i++) {
    advance(15000)
    sources[0].emit('neko_heartbeat')
  }
  assert.equal(sources.length, 1)
  advance(40000)
  assert.equal(states.at(-1), false)
  advance(1000)
  assert.equal(sources.length, 2)
  for (let i = 0; i < 100; i++) {
    const old = sources.at(-1)
    assert(old)
    old.emit('open')
    old.emit('error')
    old.emit('open')
    assert.equal(states.at(-1), false)
    assert(old.closed)
    assert.equal(pending.size, 1)
    win.dispatchEvent(new Event('online'))
    assert.equal(pending.size, 1)
  }
  for (let n = 0; n < 20; n++) {
    sources[sources.length - 1].emit('error')
    advance(15000)
  }
  assert.equal(sources.filter((s) => !s.closed).length, 1)
  close()
  win.dispatchEvent(new Event('online'))
  advance(300000)
  assert.equal(pending.size, 0)
  assert(sources.every((s) => s.closed))
})
test('snapshot coalescing cannot starve slow reads or revive disposed windows', async (t) => {
  const { advance, pending } = clock(t)
  const reads: Array<PromiseWithResolvers<void>> = []
  const pump = snapshotPump(() => {
    const read = Promise.withResolvers<void>()
    reads.push(read)
    return read.promise
  })
  pump.request()
  advance(32)
  for (let i = 0; i < 500; i++) {
    pump.request()
    advance(10)
  }
  assert.equal(reads.length, 1)
  reads[0].resolve()
  await Promise.resolve()
  advance(160)
  assert.equal(reads.length, 2)
  pump.request()
  pump.stop()
  reads[1].resolve()
  await Promise.resolve()
  advance(2000)
  assert.equal(reads.length, 2)
  assert.equal(pending.size, 0)
})
