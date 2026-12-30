import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarize } from './delivery-audit.mts'

test('review, coverage, and verified delivery are distinct, even for legacy merged rows', () => {
  const report = summarize({
    rows: [
      { id: 'a', status: 'awaiting_merge_approval', merged: true, types: ['partial'], wire: 2, manual: true },
      { id: 'b', status: 'blocked', reason: 'EXTERNAL_OUTCOME_UNKNOWN', manual: false },
      { id: 'c', status: 'blocked', reason: 'CALL_LIMIT', wire: 8 },
      { id: 'd', status: 'failed', types: ['failed'], merged: true },
    ],
  })
  assert.deepEqual(report, {
    tasks: 4,
    awaitingReview: 1,
    limitedReview: 1,
    failedCheckRows: 1,
    manualRows: 1,
    unrecordedManualRows: 2,
    knownCalls: 10,
    missingCallRows: 2,
    callLimitRows: 1,
    unresolvedOutcomeRows: 1,
    verifiedDeliveries: null,
  })
})

test('reject repeated task identifiers, missing records, and invalid shapes', () => {
  const row = { id: 'a', status: 'completed' }
  for (const rows of [[], [row, row], [{}], [{ ...row, types: 'partial' }]]) {
    assert.throws(() => summarize({ rows }))
  }
})
