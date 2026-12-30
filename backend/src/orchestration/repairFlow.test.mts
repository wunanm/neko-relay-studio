import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRepairFlow } from './engine/repairFlow.mts'
import { stateFixture } from './sparseFixture.mts'

const now = '2026-12-30T00:00:01.000Z'
const file = 'src/lib.ts'
const flow = createRepairFlow({ withProfiles: (agents) => agents, agents: [], hash: () => 'hash' })

function failedAttempt(reason: string, tiered: boolean, maxReworks = 2) {
  const syntax = reason === 'INVALID_SYNTAX'
  return stateFixture({
    mode: 'smart',
    status: 'running',
    startedAt: now,
    failureReason: reason,
    ...(tiered && { decisionTier: 'L1' }),
    policy: { budgets: { maxCalls: 8, maxWallMs: 60000 }, automation: { maxReworks } },
    plan: { strategy: 'single', nodes: [{ id: 'worker', dependsOn: [], writeScope: [file] }] },
    nodeStates: { worker: { status: 'failed', currentAttemptId: 'attempt' } },
    invocations: [
      {
        kind: 'execution',
        status: 'failed',
        nodeId: 'worker',
        attemptId: 'attempt',
        providerCallState: 'executed',
        reason,
      },
    ],
    attempts: [
      {
        id: 'attempt',
        nodeId: 'worker',
        status: 'failed',
        checks: [
          { file, passed: !syntax },
          { file, passed: false },
        ],
        targetChecks: syntax
          ? [{ file, kind: 'syntax', status: 'failed', passed: false }]
          : [
              { file, kind: 'syntax', status: 'passed', passed: true },
              { file, kind: 'type', status: 'passed', passed: true },
              { file, kind: 'text', status: 'unavailable', passed: false },
            ],
      },
    ],
    acceptance: [],
    evidence: [],
  })
}

test('repair / unavailable checks retain the actual reason without spending a retry or blaming syntax', () => {
  for (const tiered of [true, false]) {
    for (const limit of [2, 0]) {
      const state = failedAttempt('CHECK_UNAVAILABLE', tiered, limit)
      const outcome = flow.progress(state, now)
      assert.equal(outcome.status, 'needs_revision')
      assert.equal(outcome.failureReason, 'CHECK_UNAVAILABLE')
      assert.equal(outcome.syntaxIssue, undefined)
      assert.equal(outcome.repairs?.length ?? 0, 0)
      assert.equal(outcome.nodeStates.worker.status, 'failed')
      assert.equal(outcome.invocations.length, 1)
    }
  }
})

test('repair / syntax diagnostics still use the existing repair allowance', () => {
  for (const tiered of [true, false]) {
    const outcome = flow.progress(failedAttempt('INVALID_SYNTAX', tiered), now)
    assert.equal(outcome.status, 'running')
    assert.equal(outcome.repairs?.[0].reason, 'syntax')
    assert.equal(outcome.nodeStates.worker.status, 'pending')
    assert.match(outcome.repairs?.[0].feedback ?? '', /src\/lib\.ts/)
  }
})

test('repair / a raw filesystem error cannot authorize a model retry via the flattened check list', () => {
  const outcome = flow.progress(failedAttempt('EEXIST', true), now)
  assert.equal(outcome.failureReason, 'EEXIST')
  assert.equal(outcome.repairs?.length ?? 0, 0)
  assert.equal(outcome.syntaxIssue, undefined)
})
