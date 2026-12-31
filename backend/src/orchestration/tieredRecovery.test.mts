import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import type { AgentRun, JobRecord } from '../contracts.mjs'
import { fixture, tasks, waitFor } from './fixture.mts'
import { planDigest } from './planner.mts'
import { escalateRecovery, feedbackTail } from './repair.mts'
import { finishRecovery } from './replan.mts'
import { hash } from './taskDefinition.mts'

const reply = (summary: string) => ({ status: 'succeeded', summary, usage: { input: 22, output: 8 } })
const file = (name: string, contents: string) => reply(`<<<FILE: ${name}>>>\n${contents}\n<<<END_FILE>>>`)
const patch = (id = 'respond') =>
  reply(JSON.stringify({ why: '约束修订', steps: [{ id, goal: '仅修改 main.mjs 的默认返回值' }] }))
type Run = (request: AgentRun, agentId: string) => unknown

// A refusal during planning is not an execution failure. Drive the probe
// deadline explicitly so a busy runner cannot silently swap the two cases.
// The file, path validation and line counting are real. Only the launch is
// under the test clock; the recovery and polling deadlines stay on real time.
async function withProbeClock<T>(t: TestContext, phase: 'complete' | 'expired', start: () => Promise<T>) {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  let clock = performance.now()
  const now = t.mock.method(performance, 'now', () => clock)
  const probe = new AbortController()
  const timer = t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 45) return timeout(ms)
    if (phase === 'expired') {
      clock += ms + 1
      queueMicrotask(() => probe.abort())
    }
    return probe.signal
  })
  try {
    const result = await start()
    assert.equal(timer.mock.calls.filter(({ arguments: args }) => args[0] === 45).length, 1)
    return result
  } finally {
    timer.mock.restore()
    now.mock.restore()
  }
}

async function launch(
  t: TestContext,
  run: Run,
  opts: { backup?: boolean; maxCalls?: number; files?: string[]; probe?: 'complete' | 'expired' } = {}
) {
  const candidates = opts.backup ? ['writer', 'backup'] : ['writer']
  const calls: { id: string; request: AgentRun }[] = []
  const localAgents = candidates.map((agentId) => ({
    agentId,
    modelId: 'demo-flash',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    run: (request: AgentRun) => {
      calls.push({ id: agentId, request })
      return run(request, agentId)
    },
  }))
  const { input, desktopProject, request, restart } = await fixture(t, null, { localAgents })
  const name = path.join(input.workspacePath, 'main.mjs')
  const files = opts.files ?? ['main.mjs']
  for (const f of files) await writeFile(path.join(input.workspacePath, f), 'export default 1')
  const body = {
    ...input,
    mode: 'smart',
    command: '修复 main.mjs 的默认返回值',
    planning: { tiered: true, files },
    selection: { candidates, preferred: ['writer'], autoHandoff: !!opts.backup },
    approvalPolicy: { plan: 'required', merge: 'required' },
    budgets: { maxCalls: opts.maxCalls ?? 8, maxWallMs: 120000 },
  }
  const start = () => desktopProject({ action: 'launch', body })
  const { task } = await (opts.probe ? withProbeClock(t, opts.probe, start) : start())
  const route = `${tasks}/${task.id}`
  const wait = (status: string) => waitFor(request, route, status, 10000)
  const approve = async (cur: JobRecord) =>
    request(`${route}/approval`, {
      decision: 'approve',
      gate: 'plan',
      expectedUpdatedAt: cur.updatedAt,
      planVersion: cur.orchestration.planVersion,
      planHash: cur.orchestration.planHash,
      idempotencyKey: `approve-${cur.orchestration.planVersion}`,
    })
  return { task, wait, approve, restart, calls, name }
}

test('R1 uses two incremental corrections, R2 switches only to approved standby, R3 stops for fresh approval', async (t) => {
  const run: Run = (req) => (req.kind === 'planner' ? patch() : reply('not a file'))
  const { task, wait, approve, restart, calls, name } = await launch(t, run, { backup: true })
  assert.equal(task.orchestration.decisionTier, 'L0')
  assert.equal(task.orchestration.invocations.length, 0)
  assert.equal(task.orchestration.nodeStates.respond.repairStage, 'none')
  const proposal = await wait('awaiting_approval')
  const state = proposal.orchestration
  assert.deepEqual(
    calls.map((c) => c.id),
    ['writer', 'writer', 'writer', 'backup', 'backup']
  )
  assert.equal(state.planVersion, 2)
  assert.equal(state.decisionTier, 'L2')
  assert.equal(state.verificationTier, 'V2')
  assert.equal(state.plan.decisionTier, 'L2')
  assert.equal(state.nodeStates.respond.repairStage, 'R3_ESCALATED')
  assert.deepEqual(state.replans[0].rerun, ['respond'])
  assert.equal(state.handoffs.respond.reason, 'R1_EXHAUSTED')
  assert.equal(state.repairs.length, 3)
  assert.deepEqual(
    state.revisionHistory.map((r: { kind: string }) => r.kind),
    ['repair', 'repair', 'handoff', 'escalation']
  )
  assert.match(calls[1].request.prompt, /INVALID_FILE_BLOCKS/)
  assert.match(calls[4].request.prompt, /未完成的步骤/)
  assert.equal(new Set(calls.map((c) => c.request.invocationId)).size, calls.length)
  assert.equal(state.approvals.length, 1)
  assert.equal(await readFile(name, 'utf8'), 'export default 1')
  await restart()
  await approve(await wait('awaiting_approval'))
  const stopped = await wait('needs_revision')
  assert.equal(stopped.orchestration.decisionTier, 'L2')
  assert.equal(stopped.orchestration.replans.length, 1)
  assert.equal(calls.filter((c) => c.request.kind === 'planner').length, 1)
  assert.equal(calls.length, 6)
})

test('R3 rejects extra paths in an incremental patch without widening the grant', async (t) => {
  const run: Run = (req) =>
    req.kind === 'planner'
      ? reply(
          JSON.stringify({
            why: 'expand',
            steps: [{ id: 'respond', goal: '未经批准', writeScope: ['outside.mjs'] }],
          })
        )
      : file('outside.mjs', 'export default 2')
  const { wait, calls, name } = await launch(t, run)
  const { orchestration: s } = await wait('blocked')
  assert.equal(s.blockedReason, 'INVALID_RECOVERY_PLAN')
  assert.equal(s.decisionTier, 'L2')
  assert.equal(s.planVersion, 1)
  assert.deepEqual(s.plan.nodes[0].writeScope, ['main.mjs'])
  assert.equal(calls.length, 2)
  assert.equal(await readFile(name, 'utf8'), 'export default 1')
})

test('an unknown handoff receipt is never replayed, escalated or counted as zero after restart', async (t) => {
  const { wait, calls, restart } = await launch(
    t,
    (_req, id) =>
      id === 'writer'
        ? { status: 'not_started', reason: 'TIMEOUT' }
        : { status: 'unknown', reason: 'TIMEOUT' },
    { backup: true }
  )
  const { orchestration: s } = await wait('blocked')
  assert.equal(s.blockedReason, 'EXTERNAL_OUTCOME_UNKNOWN')
  assert.equal(s.nodeStates.respond.repairStage, 'R2_HANDOFF')
  assert.equal(s.invocations.length, 2)
  assert.equal(s.invocations[1].usage, undefined)
  await restart()
  const restored = await wait('blocked')
  assert.equal(restored.orchestration.invocations.at(-1).status, 'unknown')
  assert.equal(calls.length, 2)
})

test('R3 does not spend a lone remaining execution slot on replanning', async (t) => {
  const { wait, calls } = await launch(t, () => file('outside.mjs', 'export default 2'), { maxCalls: 2 })
  const { orchestration: s } = await wait('needs_revision')
  assert.equal(s.failureReason, 'BUDGET_EXCEEDED')
  assert.equal(calls.length, 1)
})

test('error tail is at most 4 KiB of intact UTF-8, retaining the last assertion', () => {
  const tail = feedbackTail(`前文${'🐈'.repeat(2000)}最后一条断言`)
  assert.ok(Buffer.byteLength(tail) <= 4096)
  assert.ok(tail.endsWith('最后一条断言'))
  assert.doesNotMatch(tail, /前文|�/)
})

test('tiered L0 repairs a failing Node test in the original isolated workspace and confirmed thread', async (t) => {
  const calls: { root: string; thread?: string; prompt: string }[] = []
  const agent = {
    agentId: 'writer',
    modelId: 'sim',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    run() {
      assert.fail('No model planning call expected')
    },
    async runNative({
      native,
      prompt,
    }: {
      native: { workspacePath: string; threadId?: string; onThread: (id: string) => void }
      prompt: string
    }) {
      calls.push({ root: native.workspacePath, thread: native.threadId, prompt })
      native.onThread('existing-thread')
      const target = path.join(native.workspacePath, 'main.mjs')
      await writeFile(target, calls.length === 1 ? 'export default 2' : 'export default 3')
      return reply('updated')
    },
  }
  const { input, desktopProject, request } = await fixture(t, null, { localAgents: [agent] })
  const root = path.join(input.workspacePath, 'code')
  await mkdir(root)
  const file = path.join(root, 'main.mjs')
  await writeFile(file, 'export default 1')
  await writeFile(
    path.join(root, 'check.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import x from './main.mjs';test('main.mjs',()=>assert.equal(x,3))"
  )
  const { task } = await desktopProject({
    action: 'launch',
    body: {
      ...input,
      mode: 'smart',
      workspacePath: root,
      command: '修复 main.mjs 的返回值',
      planning: {
        tiered: true,
        engineering: true,
        native: true,
        files: ['main.mjs'],
        test: 'check.test.mjs',
      },
      selection: { candidates: ['writer'] },
      team: { mode: 'fixed', roles: { writer: 'developer' }, size: 1, parallelism: 1, alternates: [] },
      automation: { maxReworks: 2, autoDeliver: false },
      approvalPolicy: { plan: 'required', merge: 'required' },
      budgets: { maxCalls: 4, maxWallMs: 120000 },
    },
  })
  assert.equal(task.orchestration.decisionTier, 'L0')
  const result = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval', 30000)
  const s = result.orchestration
  assert.equal(s.nodeStates.work1.repairStage, 'R1_INPLACE')
  assert.equal(s.testResult.status, 'passed')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].root, calls[1].root)
  assert.notEqual(calls[0].root, root)
  assert.equal(calls[1].thread, 'existing-thread')
  assert.match(calls[1].prompt, /反馈/)
  assert.doesNotMatch(calls[1].prompt, /修复 main.mjs 的返回值/)
  assert.equal(s.invocations[0].native.id, s.invocations[1].native.id)
  assert.equal(await readFile(file, 'utf8'), 'export default 1')
})

test('a never-started L1 timeout falls through once to a budgeted flagship plan', async (t) => {
  const files = ['main.mjs', 'other.mjs']
  const { task, wait, calls } = await launch(
    t,
    (req) => {
      if (req.maxOutputTokens === 512) return { status: 'not_started', reason: 'TIMEOUT' }
      if (req.kind === 'planner')
        return reply(
          JSON.stringify({
            deliverable: 'project',
            strategy: 'single',
            taskType: 'bug_fix',
            difficulty: 'medium',
            why: '按指定文件修改',
            acceptance: ['完整交付'],
            steps: [{ goal: '修复两处导出', files }],
          })
        )
      return reply(files.map((name) => `<<<FILE: ${name}>>>\nexport default 2\n<<<END_FILE>>>`).join('\n'))
    },
    { files }
  )
  assert.equal(task.orchestration.decisionTier, 'L1')
  const { orchestration: s } = await wait('awaiting_merge_approval')
  assert.equal(s.decisionTier, 'L2')
  assert.equal(calls.length, 3)
  assert.equal(s.invocations[0].providerCallState, 'definitely_not_executed')
  assert.equal(s.invocations[0].usage, undefined)
  assert.equal(s.invocations[1].kind, 'planner')
  assert.equal(s.invocations[2].kind, 'execution')
})

test('an unknown L1 outcome remains blocked on restart without a second charge', async (t) => {
  const { wait, calls, restart } = await launch(t, () => ({ status: 'unknown', reason: 'TIMEOUT' }), {
    files: ['main.mjs', 'other.mjs'],
  })
  await wait('blocked')
  await restart()
  const { orchestration: s } = await wait('blocked')
  assert.equal(s.decisionTier, 'L1')
  assert.equal(s.blockedReason, 'EXTERNAL_OUTCOME_UNKNOWN')
  assert.equal(calls.length, 1)
  assert.equal(s.invocations[0].usage, undefined)
})

test('R3 preserves a completed independent branch and only revises the failed subgraph', async (t) => {
  const { wait } = await launch(t, () => file('main.mjs', 'export default 2'))
  const completed: JobRecord = await wait('awaiting_merge_approval')
  const s = structuredClone(completed.orchestration)
  const previous = s.nodeStates.respond.currentAttemptId
  s.status = 'running'
  s.plan.nodes.push({
    ...s.plan.nodes[0],
    id: 'failed',
    goal: '检查接口',
    role: 'researcher',
    writeScope: [],
    deliverables: ['report.md'],
  })
  s.nodeStates.failed = { status: 'failed' }
  s.assignments.failed = 'writer'
  s.planHash = planDigest(s, hash)
  const now = new Date().toISOString()
  const proposed = escalateRecovery(s, 'MERGE_UNRESOLVED', ['failed'], '核对接口', now)
  assert.ok(proposed)
  assert.deepEqual(proposed.recoveryPlan?.rerun, ['failed'])
  assert.deepEqual(proposed.recoveryPlan?.kept, ['respond'])
  const call = { ...s.invocations[0], id: 'incremental-planning', kind: 'planner', nodeId: 'planning' }
  proposed.invocations.push(call)
  const next = finishRecovery(proposed, call, patch('failed').summary, [], hash, now)
  assert.equal(next.status, 'awaiting_approval')
  assert.equal(next.nodeStates.respond.currentAttemptId, previous)
  assert.deepEqual(next.outputs.respond, s.outputs.respond)
  assert.equal(next.nodeStates.failed.status, 'pending')
  assert.equal(next.nodeStates.failed.repairStage, 'R3_ESCALATED')
  assert.equal(next.plan.nodes[0].goal, s.plan.nodes[0].goal)
  assert.equal(next.planHash, planDigest(next, hash))
})

test('ambiguous provider timeout is held even when a driver labels it failed', async (t) => {
  const { wait, calls } = await launch(t, () => ({ status: 'failed', reason: 'TIMEOUT' }), { backup: true })
  const { orchestration: s } = await wait('blocked')
  assert.equal(s.invocations[0].status, 'unknown')
  assert.equal(s.invocations[0].providerCallState, 'unknown')
  assert.equal(s.blockedReason, 'EXTERNAL_OUTCOME_UNKNOWN')
  assert.equal(calls.length, 1)
})

test('429 refusal hands off to the authorized alternative and does not redefine scope', async (t) => {
  const { task, wait, calls, name } = await launch(
    t,
    (_req, id) =>
      id === 'writer' ? { status: 'failed', reason: 'HTTP_429' } : file('main.mjs', 'export default 3'),
    { backup: true, probe: 'complete' }
  )
  assert.equal(task.orchestration.decisionTier, 'L0')
  assert.equal(task.orchestration.recon?.lineCounts?.['main.mjs'], 1)
  const { orchestration: s } = await wait('awaiting_merge_approval')
  assert.equal(s.decisionTier, 'L0')
  assert.equal(s.nodeStates.respond.repairStage, 'R2_HANDOFF')
  assert.equal(s.handoffs.respond.reason, 'HTTP_429')
  assert.equal(s.handoffs.respond.to, 'backup')
  assert.deepEqual(s.plan.nodes[0].writeScope, ['main.mjs'])
  assert.equal(await readFile(name, 'utf8'), 'export default 1')
  assert.deepEqual(
    calls.map((c) => c.id),
    ['writer', 'backup']
  )
})

test('429 during planning after a probe timeout cannot authorize an execution handoff', async (t) => {
  const { task, wait, calls, name } = await launch(t, () => ({ status: 'failed', reason: 'HTTP_429' }), {
    backup: true,
    probe: 'expired',
  })
  assert.equal(task.orchestration.decisionTier, 'L1')
  assert.equal(task.orchestration.recon?.partial, true)
  assert.equal(task.orchestration.recon?.lineCounts?.['main.mjs'], undefined)
  const { orchestration: state } = await wait('blocked')
  assert.equal(state.blockedReason, 'HTTP_429')
  assert.equal(state.handoffs?.respond, undefined)
  assert.deepEqual(
    calls.map((c) => [c.id, c.request.kind]),
    [
      ['writer', 'planner'],
      ['writer', 'planner'],
    ]
  )
  assert.equal(await readFile(name, 'utf8'), 'export default 1')
})
