import assert from 'node:assert/strict'
import test from 'node:test'
import type { JobRecord, L1TriageOutput } from '../contracts.mjs'
import { routineDraft } from './planner.mts'

const triage: L1TriageOutput = {
  route: 'routine_code',
  taskType: 'bug_fix',
  difficulty: 'low',
  needsIndependentReview: true,
  why: '检查交互',
  acceptance: ['保留焦点'],
  writeScope: ['src/Editor.tsx'],
}
function draft(size: number, independentReview = false) {
  const task = {
    command: '修复按钮焦点',
    orchestration: {
      planning: {
        conversationExecution: true,
        engineering: true,
        independentReview,
        team: { mode: 'auto', size, members: ['writer', 'reviewer'].slice(0, size), roles: {} },
      },
    },
  } as unknown as JobRecord
  return JSON.parse(routineDraft(task, triage))
}
test('a recommendation to review cannot create a second seat for one approved member', () => {
  const plan = draft(1)
  assert.equal(plan.steps.length, 1)
  assert.equal(plan.steps[0].slot, 1)
  assert.deepEqual(plan.steps[0].files, triage.writeScope)
  assert.equal(triage.needsIndependentReview, true)
})
test('a required reviewer must not be silently removed even when assignment is impossible', () => {
  assert.equal(draft(1, true).steps[1].duty, 'reviewer')
  assert.equal(draft(2).steps[1].duty, 'reviewer')
})
