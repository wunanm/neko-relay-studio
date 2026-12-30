import assert from 'node:assert/strict'
import { test } from 'node:test'
import { required } from '../required.mts'
import { openTurn } from './drivers/codex/agent.mts'

const options = { beforeTurn: () => true, workspacePath: '', handoffPrompt: '', model: 'fixture' }

test('Codex / retry an empty preflight once, preserve existing thread and dispatch exactly once', async () => {
  const native = { threadId: 'same-thread', onThread() {}, onEvent() {} }
  let attempts = 0,
    charges = 0
  const result = required(
    await openTurn(
      {
        ...options,
        native,
        beforeTurn() {
          charges++
          return true
        },
      },
      async (r) => {
        assert.equal(r.native, native)
        if (++attempts === 1) return null
        assert(required(r.beforeTurn, 'r.beforeTurn')())
        return { turnId: 'original', model: 'fixture', rawResponse: 'ok' }
      },
      async (ms) => assert.equal(ms, 800)
    ),
    'result'
  )
  assert.equal(result.turnId, 'original')
  assert.equal(attempts, 2)
  assert.equal(charges, 1)
  attempts = 0
  assert.equal(
    await openTurn(
      {
        ...options,
        beforeTurn() {
          assert.fail()
        },
      },
      async () => {
        attempts++
        return null
      },
      async () => {}
    ),
    null
  )
  assert.equal(attempts, 2)
})

test('Codex / no preflight retry once account check begins, on unknown errors, or after cancellation', async () => {
  for (const authorized of [true, false]) {
    let attempts = 0
    await openTurn(
      {
        ...options,
        beforeTurn() {
          return authorized
        },
      },
      async (r) => {
        attempts++
        assert.equal(required(r.beforeTurn, 'r.beforeTurn')(), authorized)
        return null
      },
      async () => assert.fail()
    )
    assert.equal(attempts, 1)
  }
  const ctl = new AbortController()
  let attempts = 0
  await assert.rejects(
    openTurn(
      { ...options, signal: ctl.signal },
      async () => {
        attempts++
        return null
      },
      async () => ctl.abort()
    ),
    { name: 'AbortError' }
  )
  assert.equal(attempts, 1)
  await assert.rejects(
    openTurn(
      options,
      async () => {
        throw Error('unknown')
      },
      async () => assert.fail()
    ),
    /unknown/
  )
})
