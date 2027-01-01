import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { checkedCandidateFailure, repairFiles } from './candidateFailure.mts'
import { executionProgress } from './executionProgress.mts'
import { checkCandidate } from './projectChecks.mts'
import { taskFixture } from './sparseFixture.mts'
import { transition } from './workflow.mts'

const original = { 'one.txt': 'original\n', 'two.txt': 'unchanged\n' }
function conversation() {
  const files = Object.keys(original)
  const baseline: Record<string, string | null> = Object.fromEntries(
    Object.entries(original).map(([file, body]) => [file, createHash('sha256').update(body).digest('hex')])
  )
  return taskFixture({
    id: 'check',
    updatedAt: 'now',
    orchestration: {
      status: 'awaiting_merge_approval',
      planning: { conversationExecution: true, files, references: ['read.txt'] },
      project: { files, baseline, source: original },
      documents: { ...original },
      plan: { nodes: [{ id: 'step', writeScope: files }], acceptanceCriteria: [] },
      subjectHash: 'delivery',
      invocations: [],
      nodeStates: {},
      approvals: [],
      evidence: [],
      policy: { budgets: { maxCalls: 3 }, approval: { merge: 'required' }, requiredGates: [] },
    },
  })
}

test('draft / unchanged file blocks fail only for a complete delivery and cannot bypass scope', async () => {
  const task = conversation()
  const submit = (files: Record<string, string | null>) =>
    checkCandidate({ writeScope: Object.keys(files) }, { status: 'succeeded' }, files, task)
  const unchanged = await submit(original)
  assert.equal(unchanged.reason, 'UNCHANGED_SUBMISSION')
  assert(!checkedCandidateFailure(unchanged.reason))
  assert(!unchanged.targetChecks?.some((c) => c.kind === 'companion'))
  assert.equal((await submit({ ...original, 'read.txt': 'new' })).reason, 'WRITE_OUT_OF_SCOPE')
  assert.equal((await submit({ 'one.txt': original['one.txt'] })).status, 'succeeded')
  const mixed = await submit({ ...original, 'one.txt': 'changed\n' })
  assert.equal(mixed.status, 'succeeded')
  assert.deepEqual(Object.keys(mixed.files ?? {}), Object.keys(original))
})

test('A hold is an exact, settled writer reply and never a file operation or scope override', async () => {
  const task = conversation()
  const node = { writeScope: Object.keys(original) }
  const summary = '<<<HOLD_FOR_CONFIRMATION>>>'
  const result = { status: 'succeeded' as const, summary }
  const hold = await checkCandidate(node, result, undefined, task)
  assert.equal(hold.reason, 'WORKER_REQUESTED_HOLD')
  assert(!hold.files && !hold.checks && !hold.targetChecks)
  assert.equal(
    (await checkCandidate(node, result, { ...original, 'read.txt': 'bad' }, task)).reason,
    'WRITE_OUT_OF_SCOPE'
  )
  assert.equal(
    (await checkCandidate(node, result, { ...original, 'one.txt': 'new' }, task)).reason,
    'WORKER_REQUESTED_HOLD'
  )
  const body = `<<<FILE: one.txt>>>\n${summary}\n<<<END_FILE>>>\n<<<FILE: two.txt>>>\ntext\n<<<END_FILE>>>`
  assert.equal(
    (await checkCandidate(node, { ...result, summary: body }, undefined, task)).status,
    'succeeded'
  )
  assert.notEqual((await checkCandidate(node, result)).reason, 'WORKER_REQUESTED_HOLD')
})

test('draft / a subject hash alone cannot enable Diff or approve a legacy unchanged delivery', () => {
  const task = conversation()
  const state = task.orchestration
  assert.equal(executionProgress(task).hasDiff, false)
  assert.throws(
    () =>
      transition(
        state,
        { type: 'approval', gate: 'merge', decision: 'approve', subjectHash: 'delivery' },
        { subjectHash: 'delivery', acceptanceDefHash: 'definition', actor: 'desktop' }
      ),
    { code: 'GATE_PENDING' }
  )
  assert.equal(
    transition(
      { ...state, status: 'verifying' },
      { type: 'verified' },
      {
        subjectHash: 'delivery',
        acceptanceDefHash: 'definition',
      }
    ).status,
    'needs_revision'
  )
  assert.equal(executionProgress({ ...task, orchestration: { ...state, documents: {} } }).hasDiff, false)
  state.documents['read.txt'] = 'a reference cannot create a diff'
  assert.equal(executionProgress(task).hasDiff, false)
  state.documents['one.txt'] = 'original\r\n'
  assert.equal(executionProgress(task).hasDiff, true)
  state.documents['one.txt'] = ''
  state.project.baseline['one.txt'] = null
  assert.equal(executionProgress(task).hasDiff, true)
})

test('draft / a self-contradictory test is rejected before execution even with incomplete imports', async () => {
  const file = 'src/wire.test.mts'
  const body = [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { input } from './unknown.mts'",
    "test('wire size', () => {",
    "  const label = '🍵'.repeat(50)",
    '  const encoded = JSON.stringify({ label })',
    '  assert.ok(Buffer.byteLength(encoded) >= 1024)',
    '  input(encoded)',
    '})',
  ].join('\n')
  const reply = await checkCandidate(
    { writeScope: [file] },
    { status: 'succeeded' },
    { [file]: body },
    taskFixture({
      command: '补一条单测',
      orchestration: {
        planning: { conversationExecution: true, draftUnit: true },
        project: { files: [file], source: {}, baseline: { [file]: null } },
      },
    })
  )
  assert.equal(reply.reason, 'DRAFT_CHECK_FAILED')
  assert(checkedCandidateFailure(reply.reason))
  assert(!checkedCandidateFailure('EXTERNAL_OUTCOME_UNKNOWN'))
  assert(reply.targetChecks?.some((c) => c.kind === 'type' && c.status === 'partial'))
  assert(!reply.targetChecks?.some((c) => c.kind === 'companion'))
  const feedback = repairFiles({
    id: 'attempt',
    nodeId: 'node',
    agentId: 'member',
    status: 'failed',
    checks: reply.checks,
    targetChecks: reply.targetChecks,
  })
  assert.equal(feedback?.length, 1)
  assert.match(feedback?.[0] ?? '', /wire\.test\.mts.*7.*UTF-8.*未执行/)
  assert.doesNotMatch(feedback?.[0] ?? '', /缺少依赖|unknown\.mts|🍵/)
})
