import test from 'node:test'
import assert from 'node:assert/strict'
import { consultationDeadline, timeoutNotice } from './consultationDeadline.mjs'
import { observeConsultation } from './drivers/antigravity/cli.mjs'

function setup() {
  const user = new AbortController()
  let time = 0,
    fire: (() => void) | undefined,
    due: number
  const deadline = consultationDeadline(user.signal, {
    now: () => time,
    schedule: (fn, delay) => {
      assert(typeof fn === 'function')
      fire = () => fn()
      due = time + delay
      return () => {
        fire = undefined
      }
    },
  })
  const at = (t: number) => {
    time = t
    if (fire && time >= due) fire()
  }
  const emit = (event: Parameters<typeof observeConsultation>[0]) =>
    observeConsultation(event, deadline.progress)
  return { user, at, deadline, emit }
}
test('recent output grants a single bounded wait; no partial text or private material in diagnostics', () => {
  const { at, deadline, emit } = setup()
  at(176000)
  emit({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'private' } })
  at(180000)
  assert.equal(deadline.signal.aborted, false)
  assert.equal(deadline.snapshot().extended, true)
  at(239900)
  emit({ event: 'message_delta', textDelta: 'partial' })
  at(240000)
  assert.equal(deadline.signal.reason.name, 'TimeoutError')
  assert.deepEqual(deadline.snapshot(), {
    elapsedMs: 240000,
    firstOutputMs: 176000,
    lastOutputMs: 239900,
    extended: true,
    timeout: true,
    resultMs: undefined,
  })
  assert.match(timeoutNotice(deadline.snapshot()), /240/)
})
test('silent, stale and tool-only calls time out on the original deadline', () => {
  for (const previous of [false, true]) {
    const { at, deadline, emit } = setup()
    if (previous) emit({ event: 'text_delta', text: 'a' })
    at(178000)
    emit({ event: 'step_update', step_update: { step_type: 'command', text_delta: 'noise' } })
    emit({ event: 'message_delta', textDelta: '' })
    at(180000)
    assert.equal(deadline.snapshot().timeout, true)
    assert.equal(deadline.snapshot().extended, false)
  }
})
test('result frame without process exit is distinguished from an unfinished generation', () => {
  const { at, deadline, emit } = setup()
  at(171000)
  emit({ event: 'text_delta', delta: { text: 'sample' } })
  emit({ event: 'result' })
  at(180000)
  assert.equal(deadline.signal.aborted, true)
  assert.match(timeoutNotice(deadline.snapshot()), /结束帧/)
})
test('manual cancellation always wins and cleanup prevents late expiry', () => {
  for (const cancel of [true, false]) {
    const { user, at, deadline } = setup()
    at(179000)
    deadline.progress('output')
    at(180000)
    if (cancel) user.abort()
    deadline.dispose()
    at(241000)
    assert.equal(deadline.signal.aborted, cancel)
    assert.equal(deadline.snapshot().timeout, false)
  }
})
