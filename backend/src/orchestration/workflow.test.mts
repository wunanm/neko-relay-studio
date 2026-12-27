import { stateFixture } from './sparseFixture.mts'
import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { transition } from './workflow.mts'

const draft = stateFixture({
  status: 'draft',
  mode: 'smart',
  approvals: [],
  invocations: [],
  evidence: [],
  policy: { approval: { plan: 'required', merge: 'required' }, requiredGates: ['test'] },
})
const plan = {
  schemaVersion: 1,
  goal: '检查项目',
  taskType: 'testing',
  complexity: 'low',
  risk: 'low',
  assumptions: [],
  blockingQuestions: [],
  strategy: 'single',
  acceptanceCriteria: [{ id: 'ac', description: '测试通过' }],
  nodes: [
    {
      id: 'check',
      goal: '运行测试',
      role: 'tester',
      difficulty: 'low',
      capabilities: ['test'],
      dependsOn: [],
      deliverables: ['报告'],
      acceptanceIds: ['ac'],
      writeScope: [],
    },
  ],
}
const ctx = { planHash: 'p', subjectHash: 'tree', acceptanceDefHash: 'def', actor: 'user', now: 123 }
const planning = transition(draft, { type: 'plan' })
const ready = transition(stateFixture(planning), { type: 'planReady', plan }, ctx)

test('暂停不跳过计划审批，未解决的问题需要重新规划', () => {
  const blocked = transition(
    stateFixture(planning),
    { type: 'planReady', plan: { ...plan, blockingQuestions: ['版本？'] } },
    ctx
  )
  assert.equal(required(blocked, 'blocked').status, 'blocked')
  assert.throws(() => transition(stateFixture(blocked), { type: 'start' }, ctx), {
    code: 'INVALID_TRANSITION',
  })
  const resumed = transition(stateFixture(transition(stateFixture(ready), { type: 'pause' })), {
    type: 'resume',
  })
  assert.equal(required(resumed, 'resumed').status, 'awaiting_approval')
  const approval = { type: 'approval', gate: 'plan', decision: 'approve', planVersion: 1, planHash: 'old' }
  assert.throws(() => transition(stateFixture(resumed), approval, ctx), { code: 'ORCHESTRATION_CONFLICT' })
})

test('审批、执行、验收到完成，失败报告和已变化的集成版本不能放行', () => {
  const queued = transition(
    stateFixture(ready),
    { type: 'approval', gate: 'plan', decision: 'approve', planVersion: 1, planHash: 'p' },
    ctx
  )
  const running = transition(stateFixture(queued), { type: 'start' }, ctx)
  const verifying = transition(stateFixture({ ...running, nodeStates: { check: { status: 'succeeded' } } }), {
    type: 'verify',
  })
  const report = {
    id: 'r',
    status: 'passed',
    validity: 'valid',
    acceptanceIds: ['ac'],
    planVersion: 1,
    subject: { scope: 'integrated_tree', treeHash: 'tree' },
    acceptanceDefHash: 'def',
    source: 'engine',
    kind: 'automated_test',
    gateId: 'test',
    exitCode: 0,
  }
  const result = stateFixture({
    ...verifying,
    acceptance: [{ id: 'ac', status: 'passed', evidenceIds: ['r'] }],
    evidence: [report],
  })
  const conflict = stateFixture({
    ...result,
    evidence: [report, { ...report, id: 'failed', status: 'failed' }],
  })
  assert.throws(() => transition(conflict, { type: 'verified' }, ctx), { code: 'GATE_PENDING' })
  const waiting = transition(result, { type: 'verified' }, ctx)
  const approve = { type: 'approval', gate: 'merge', decision: 'approve', subjectHash: 'tree' }
  assert.throws(() => transition(stateFixture(waiting), approve, { ...ctx, subjectHash: 'changed' }), {
    code: 'ORCHESTRATION_CONFLICT',
  })
  assert.equal(required(transition(stateFixture(waiting), approve, ctx), 'transition').status, 'completed')
})

test('规划调用没有 Attempt，仍需等到确认停止，费用可待结算', () => {
  const call = { id: 'planner', providerCallStartedAt: 1, status: 'unknown' }
  const waiting = transition(stateFixture({ ...planning, invocations: [call] }), { type: 'cancel' }, ctx)
  assert.equal(required(waiting, 'waiting').status, 'cancelling')
  assert.deepEqual(
    required(required(waiting, 'waiting').cancellation, 'waiting.cancellation').unresolvedInvocationIds,
    ['planner']
  )
  const stopped = stateFixture({ ...waiting, invocations: [{ ...call, status: 'cancelled' }] })
  const done = transition(stopped, { type: 'cancelProgress' })
  assert.equal(required(done, 'done').status, 'cancelled')
  assert.throws(() => transition(stateFixture(done), { type: 'resume' }), { code: 'INVALID_TRANSITION' })
})
