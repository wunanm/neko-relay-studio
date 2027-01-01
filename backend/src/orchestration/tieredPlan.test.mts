import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import type { AgentRun, JobRecord } from '../contracts.mjs'
import { triageSchema } from './decisionRouter.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { checkCandidate } from './project.mts'
import { reviewerLimit } from './review.mts'
import { boundedTriage, triagePrompt } from './tieredPlan.mts'

const textOnly = { textOnly: true, generateTests: false, proposeFiles: false }
const team = { mode: 'auto', size: 1, parallelism: 1 }
const single = '<<<FILE: main.mjs>>>\nexport default 2\n<<<END_FILE>>>'
const triage = {
  route: 'routine_text',
  taskType: 'docs',
  difficulty: 'low',
  writeScope: [],
  needsIndependentReview: false,
  acceptance: ['说明原因'],
  why: '只需文字说明',
}
const plan = {
  deliverable: 'text',
  strategy: 'single',
  taskType: 'docs',
  difficulty: 'low',
  why: '一步交付',
  acceptance: ['说明原因'],
  steps: [{ goal: '说明原因', files: [] }],
}
async function sample(
  t: TestContext,
  answers: (object | string)[],
  name = 'writer-flash',
  agentId = 'writer'
) {
  const calls: AgentRun[] = []
  const localAgents = [
    {
      agentId,
      modelId: name,
      health: { status: 'available' },
      capabilities: { tags: ['text'] },
      async run(req: AgentRun) {
        calls.push(req)
        const answer = await answers.shift()
        if (typeof answer === 'object' && 'status' in answer) return answer
        return {
          status: 'succeeded',
          summary: typeof answer === 'string' ? answer : JSON.stringify(answer),
          usage: { input: 15, output: 10 },
        }
      },
    },
  ]
  const { input, desktopProject, request } = await fixture(t, null, { localAgents })
  const launch = (planning: object, options: object = {}) =>
    desktopProject({
      action: 'launch',
      body: {
        ...input,
        mode: 'smart',
        selection: { candidates: [agentId] },
        planning: { tiered: true, ...planning },
        approvalPolicy: { plan: 'required', merge: 'required' },
        budgets: { maxCalls: 5, maxWallMs: 120000 },
        ...options,
      },
    })
  return { input, launch, request, calls }
}

test('L0 dispatches a selected existing file with no planning receipt or automatic writeback', async (t) => {
  const { input, launch, request, calls } = await sample(t, [single])
  const target = path.join(input.workspacePath, 'main.mjs')
  await writeFile(target, 'export default 1')
  const { task } = await launch({ files: ['main.mjs'] })
  assert.equal(task.orchestration.status, 'queued')
  assert.equal(task.orchestration.plan.decisionTier, 'L0')
  assert.equal(task.orchestration.plan.verificationTier, 'V1')
  const pending = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['execution']
  )
  assert.equal(pending.orchestration.invocations.length, 1)
  assert.equal(await readFile(target, 'utf8'), 'export default 1')
  assert.equal((await launch({ files: ['main.mjs'] })).task.id, task.id)
  assert.equal(calls.length, 1)
})
test('L0 text skips the planner while retaining the V0 delivery receipt', async (t) => {
  const { launch, request, calls } = await sample(t, ['解释'])
  const { task } = await launch(textOnly, { team, workspacePath: '' })
  assert.equal(task.orchestration.status, 'queued')
  const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'completed')
  assert.equal(s.verificationTier, 'V0')
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['execution']
  )
  assert.equal(s.documents['result.md'], '解释')
})
test('explicit conversation triage sends one complete file list and keeps every scope restriction', () => {
  const files = ['src/id.ts', 'src/Relay.ts', 'src/Tool.ts']
  const command = '在 src/id.ts 导出辅助函数，并在 src/Relay.ts 和 src/Tool.ts 的请求校验处复用它'
  const input = {
    command,
    orchestration: {
      planning: { files, conversationExecution: true, references: ['doc.md'], forbiddenPaths: ['private/'] },
      recon: { explicitPaths: files, candidatePaths: [] },
      context: { conversation: { history: [], attachments: [] } },
    },
  }
  const raw = triagePrompt(input as unknown as JobRecord)
  const data = JSON.parse(raw)
  assert.deepEqual(data.schema, triageSchema)
  assert.equal(data.command, command)
  assert.deepEqual(data.requiredPaths, files)
  assert.deepEqual(data.readOnly, ['doc.md'])
  assert.deepEqual(data.forbiddenPaths, ['private/'])
  assert.equal(raw.split(JSON.stringify(files)).length, 2)
  assert(!raw.includes('matchedLiterals'))
  assert.match(data.instruction, /routine_code/)
  assert.match(data.instruction, /escalate_complex/)
  assert.match(data.instruction, /512 tokens/)
  assert(Buffer.byteLength(raw) < 1600)
  for (const recon of [
    { explicitPaths: files.slice(1), candidatePaths: [] },
    { explicitPaths: files, candidatePaths: ['src/another.ts'] },
  ]) {
    const fallback = triagePrompt({
      ...input,
      orchestration: { ...input.orchestration, recon },
    } as unknown as JobRecord)
    assert.deepEqual(JSON.parse(fallback).confirmedPaths, recon.explicitPaths)
  }
  const history = [{ sender: 'user', text: '保留字段' }]
  const quotedReply = { sender: 'agent', text: '按既有约束操作' }
  const context = { conversation: { history, quotedReply } }
  const referenced = JSON.parse(
    triagePrompt({ ...input, orchestration: { ...input.orchestration, context } } as unknown as JobRecord)
  )
  assert.deepEqual(referenced.recent, history)
  assert.deepEqual(referenced.quotedReply, quotedReply)
  assert.match(referenced.instructionScope, /问答仅供理解需求/)
})
test('L1 sends exactly one bounded triage request and never sends the local topology', async (t) => {
  const { input, launch, request, calls } = await sample(t, [triage, '完成'])
  await writeFile(path.join(input.workspacePath, 'secret-hidden-file.js'), 'secret')
  const { task } = await launch({})
  const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'completed')
  assert.equal(s.plan.decisionTier, 'L1')
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['planner', 'execution']
  )
  assert.equal(calls[0].timeoutMs, 8000)
  assert.equal(calls[0].maxOutputTokens, 512)
  assert.equal(calls[0].reasoningEffort, 'low')
  assert.doesNotMatch(calls[0].prompt, /secret-hidden-file/)
  assert.equal(s.invocations[0].usage.output, 10)
})
test('Codex L1 allows a cold CLI start and one reply within the task wall limit', async (t) => {
  for (const maxWallMs of [120000, 6000]) {
    const { launch, request, calls } = await sample(t, [triage, '完成'], 'gpt-codex', 'codex')
    const { task } = await launch({}, { budgets: { maxCalls: 5, maxWallMs } })
    const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'completed')
    assert.equal(s.plan.decisionTier, 'L1')
    assert.equal(calls[0].timeoutMs, Math.min(maxWallMs, 45000))
    assert.equal(calls[0].maxOutputTokens, 512)
    assert.deepEqual(
      calls.map((c) => c.kind),
      ['planner', 'execution']
    )
  }
})
test('a triage deadline records an unresolved receipt without another request', async (t) => {
  const { launch, request, calls } = await sample(t, [new Promise(() => {})], 'gpt-codex', 'codex')
  const { task } = await launch({}, { budgets: { maxCalls: 5, maxWallMs: 1000 } })
  const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'blocked')
  assert.equal(s.blockedReason, 'EXTERNAL_OUTCOME_UNKNOWN')
  assert.equal(s.invocations[0].reason, 'TRIAGE_RECEIPT_TIMEOUT')
  assert.equal(s.invocations[0].status, 'unknown')
  assert.equal(calls.length, 1)
})
test('invalid L1 output spends one receipt before L2, never a second triage', async (t) => {
  const { launch, request, calls } = await sample(t, ['{bad', plan, '完成'])
  const { task } = await launch({})
  const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
  assert.equal(s.decisionTier, 'L2')
  assert.equal(s.verificationTier, 'V2')
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['planner', 'planner', 'execution']
  )
  assert.deepEqual(
    calls.map((c) => c.maxOutputTokens),
    [512, undefined, undefined]
  )
  assert.equal(s.invocations.length, 3)
})
test('indeterminate triage never invokes a fallback planner', async (t) => {
  const { launch, request, calls } = await sample(t, [{ status: 'unknown' }])
  const { task } = await launch({})
  const route = `${tasks}/${task.id}`
  for (let i = 0; i < 100; i++) {
    const s = (await request(route)).task.orchestration
    if (s.invocations[0]?.status === 'unknown') {
      assert.notEqual(s.status, 'planning')
      assert.equal(calls.length, 1)
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail('missing unknown receipt')
})
test('L2 collaboration without a second seat needs human approval of the actual result', async (t) => {
  const { launch, request, calls } = await sample(t, [
    { ...plan, strategy: 'team', steps: [{ ...plan.steps[0], duty: 'researcher', after: [] }] },
    '结果',
  ])
  const { task } = await launch(textOnly, { team, command: '需要多人独立复核跨模块架构重构' })
  const route = `${tasks}/${task.id}`
  const pending = await waitFor(request, route, 'awaiting_merge_approval')
  const s = pending.orchestration
  assert.equal(s.verificationTier, 'V2')
  assert.equal(s.decisionTier, 'L2')
  assert.equal(s.workflow, 'text')
  assert.equal(s.acceptance[0].status, 'awaiting_human')
  assert.equal(s.documents['result.md'], '结果')
  assert.equal(calls[0].maxOutputTokens, undefined)
  const approve = {
    gate: 'merge',
    decision: 'approve',
    subjectHash: s.subjectHash,
    expectedUpdatedAt: pending.updatedAt,
    idempotencyKey: 'merge',
  }
  await request(`${route}/approval`, { ...approve, subjectHash: 'stale' }, 409)
  assert.equal((await request(route)).task.orchestration.status, 'awaiting_merge_approval')
  const done = await request(`${route}/approval`, approve)
  assert.equal(done.task.orchestration.status, 'completed')
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['planner', 'execution']
  )
})
test('review budgets and targeted syntax checks are bounded', async () => {
  assert.equal(reviewerLimit(10000), 4000)
  assert.equal(reviewerLimit(200000), 32000)
  assert.equal(reviewerLimit(), 13107)
  for (const [file, content] of [
    ['broken.ts', 'let x: = ;'],
    ['bad.json', '{'],
    ['bad.txt', '\ud800'],
  ]) {
    const result = await checkCandidate({ writeScope: [file] }, { status: 'succeeded' }, { [file]: content })
    assert.equal(result.reason, 'INVALID_SYNTAX')
  }
})

test('a driver ignoring cancellation does not stall or authorize another call', async () => {
  const controller = new AbortController()
  const work = boundedTriage(new Promise<never>(() => {}), controller.signal)
  controller.abort()
  assert.deepEqual(await work, { status: 'unknown' })
})
test('a failed L1 cannot grant a larger scope by returning a guessed path', async (t) => {
  const { input, launch, request, calls } = await sample(t, [
    { ...triage, route: 'routine_code', writeScope: ['untouched.mjs'] },
    plan,
    '说明',
  ])
  await writeFile(path.join(input.workspacePath, 'untouched.mjs'), 'private')
  const { task } = await launch({ proposeFiles: true })
  const s = (await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')).orchestration
  assert.equal(s.decisionTier, 'L2')
  assert.equal(s.project, undefined)
  assert.equal(calls.length, 3)
  assert.equal(await readFile(path.join(input.workspacePath, 'untouched.mjs'), 'utf8'), 'private')
})
test('multi-person L2 plan reserves an independent reviewer from the approved roster', async (t) => {
  const calls: { agent: string; kind?: string }[] = []
  const localAgents = ['first', 'second'].map((agentId, i) => ({
    agentId,
    modelId: i ? 'claude-example' : 'gpt-example',
    providerId: i ? 'provider-b' : 'provider-a',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run(req: AgentRun) {
      calls.push({ agent: agentId, kind: req.kind })
      return {
        status: 'succeeded',
        summary:
          req.kind === 'planner'
            ? JSON.stringify({
                ...plan,
                strategy: 'team',
                steps: [{ ...plan.steps[0], duty: 'researcher', after: [] }],
              })
            : req.kind === 'review'
              ? 'PASS'
              : '说明',
        usage: { input: 12, output: 3 },
      }
    },
  }))
  const { input, desktopProject, request } = await fixture(t, null, { localAgents })
  const { task } = await desktopProject({
    action: 'launch',
    body: {
      ...input,
      mode: 'smart',
      command: '请多人独立核对结果',
      team: { mode: 'auto', size: 2, parallelism: 2 },
      selection: { candidates: ['first', 'second'] },
      planning: { tiered: true, ...textOnly },
      approvalPolicy: { plan: 'required', merge: 'required' },
      budgets: { maxCalls: 5, maxWallMs: 120000 },
    },
  })
  const s = (await waitFor(request, `${tasks}/${task.id}`, 'completed')).orchestration
  assert.equal(s.workflow, 'independent_review')
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['planner', 'execution', 'review']
  )
  assert.notEqual(calls[1].agent, calls[2].agent)
  assert.equal(s.reviews[0].passed, true)
  assert.equal(s.reviews[0].subjectHash, s.subjectHash)
})

test('L1 can scope two approved code files, validate both and stop before writing', async (t) => {
  const files = ['main.mjs', 'other.mjs']
  const { input, launch, request, calls } = await sample(t, [
    { ...triage, route: 'routine_code', taskType: 'bug_fix', writeScope: files },
    [single, single.replace('main.mjs', 'other.mjs')].join('\n'),
  ])
  for (const file of files) await writeFile(path.join(input.workspacePath, file), 'export default 1')
  const { task } = await launch({ files }, { team })
  const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
  assert.equal(s.decisionTier, 'L1')
  assert.equal(s.verificationTier, 'V1')
  assert.deepEqual(s.plan.nodes[0].writeScope, files)
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['planner', 'execution']
  )
  assert.equal(s.attempts.at(-1).checks.length, 2)
  for (const file of files)
    assert.equal(await readFile(path.join(input.workspacePath, file), 'utf8'), 'export default 1')
})
test('a model without a low-latency preset does not get an extra classification request', async (t) => {
  const { launch, request, calls } = await sample(t, [plan, '交付'], 'ordinary')
  const { task } = await launch({})
  const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
  assert.equal(s.decisionTier, 'L2')
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['planner', 'execution']
  )
  assert.equal(calls[0].maxOutputTokens, undefined)
})
