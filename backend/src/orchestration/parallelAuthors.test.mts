import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { executionIntent, executionRequest, executionScope } from '../../../packages/protocol/index.mts'
import type { AgentRun, RuntimeMember, StepSpec } from '../contracts.mjs'
import { fixture, tasks, waitFor } from './fixture.mts'
import { modelKey, parallelRequest } from './parallelAuthors.mts'
import { chooseRecoveryReviewer, replacement } from './scheduler.mts'
import { stateFixture, stepFixture } from './sparseFixture.mts'
import { matchTeam } from './team.mts'

const files = ['src/width.ts', 'src/height.ts']
const command =
  '请用三位不同模型，两位并行开发，修改 src/width.ts 和 src/height.ts，各自把数值改为 20，最后由第三位工友独立审核。'
const baseline = 'export const value = 0\n'
const change = (name: string, value: number) =>
  `<<<FILE: ${name}>>>\nexport const value = ${value}\n<<<END_FILE>>>`
const draft = (kind: 'good' | 'serial' | 'collapsed') =>
  JSON.stringify({
    strategy: 'team',
    deliverable: 'project',
    taskType: 'bug_fix',
    difficulty: 'medium',
    acceptance: ['最终宽度和高度均为 20'],
    why: '分别处理两个属性',
    steps:
      kind === 'collapsed'
        ? [{ goal: '修复两个属性', duty: 'developer', slot: 1, files, after: [] }]
        : files.map((file, i) => ({
            goal: `修复 ${file}`,
            duty: 'developer',
            slot: i + 1,
            files: [file],
            after: kind === 'serial' && i ? [1] : [],
          })),
  })

async function room(
  t: TestContext,
  first: Parameters<typeof draft>[0],
  count = 3,
  duplicate = false,
  paid?: 'execution' | 'review',
  requirement = command
) {
  const calls: string[] = []
  const reviews: string[] = []
  let active = 0,
    peak = 0
  const localAgents = ['codex', 'dsh', 'neko:gemini-4-neon-medium'].slice(0, count).map((agentId, i) => ({
    agentId,
    modelId: duplicate && !i ? 'deepseek-v4' : ['gpt-6', 'deepseek-v4', 'gemini-4-neon-medium'][i],
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    ...(paid &&
      agentId === 'dsh' && {
        priced: true,
        metered: true,
        providerId: 'test',
        current: () => true,
        connection: { connectionId: 'sample', accountKey: 'test', configVersion: 1 },
        billingRates: { input: 2, output: 3, source: 'fixture', currency: 'CNY' },
      }),
    async run({ kind, prompt }: AgentRun) {
      assert(kind)
      calls.push(kind)
      const usage = { input: 30, output: 12 }
      if (kind === 'planner' || kind === 'plan_repair')
        return { status: 'succeeded', usage, summary: draft(kind === 'planner' ? first : 'good') }
      if (kind === 'review') {
        reviews.push(prompt)
        return {
          status: 'succeeded',
          usage,
          summary: reviews.length === 1 ? 'REVISE: src/height.ts 的 value 应为 20，不能为 19。' : 'PASS',
        }
      }
      const line = prompt.split('\n').find((s) => s.startsWith('{"requirement"'))
      assert(line)
      const assigned: string[] = JSON.parse(line).assigned
      active++
      peak = Math.max(active, peak)
      try {
        await new Promise((resolve) => setTimeout(resolve, 80))
        return {
          status: 'succeeded',
          usage,
          summary: assigned.map((f) => change(f, f === files[1] && !reviews.length ? 19 : 20)).join('\n'),
        }
      } finally {
        active--
      }
    },
  }))
  const { input, request, desktopProject } = await fixture(
    t,
    paid
      ? {
          allowedKinds: ['unknown_quota'],
          verifyGrant(db) {
            assert(db.isTransaction)
            return { authorized: true }
          },
        }
      : null,
    { localAgents }
  )
  const workspacePath = path.join(input.workspacePath, 'example')
  await mkdir(path.join(workspacePath, 'src'), { recursive: true })
  for (const file of files) await writeFile(path.join(workspacePath, file), baseline)
  const idx = 'orchestration/channels'
  const { people } = await request(idx)
  const { channel } = await request(idx, {
    action: 'create',
    kind: 'group',
    title: '三人合作',
    members: people.map((m: { id: string; defaultKey: string }) => ({ id: m.id, key: m.defaultKey })),
  })
  const binding = (
    await request(`${idx}/${channel.id}/preferences`, { action: 'project', path: workspacePath })
  ).channel.preferences.project.id
  const body = executionRequest({
    idempotencyKey: randomUUID(),
    channelId: channel.id,
    channelRevision: channel.revision,
    workspacePath,
    command: paid ? command.replace('第三位工友', paid === 'review' ? ' dsh ' : ' codex ') : requirement,
    ...(paid && { budget: 2 }),
    candidates: localAgents.map((x) => x.agentId),
    native: false,
    images: [],
    conversation: {
      binding,
      history: [],
      attachments: [],
      ...(paid && {
        paidSeats: [
          { key: people.find((p: { id: string }) => p.id === 'dsh').defaultKey, input: 2, output: 3 },
        ],
      }),
    },
  })
  const launch = () => desktopProject({ action: 'launch', body })
  return { calls, reviews, peak: () => peak, launch, request, workspacePath }
}

for (const kind of ['collapsed', 'serial', 'good'] as const) {
  test(`自动组队 / 并行开发、第三人审查和返工复审 ${kind}`, async (t) => {
    const r = await room(t, kind)
    const { task } = await r.launch()
    const url = `${tasks}/${task.id}`
    const { orchestration: s } = await waitFor(r.request, url, 'awaiting_merge_approval', 20000)
    assert.equal(r.peak(), 2)
    assert.equal(r.calls.filter((k) => k === 'plan_repair').length, Number(kind !== 'good'))
    assert.equal(s.decisionTier, 'L2')
    assert.equal(s.workflow, 'independent_review')
    assert.equal(new Set(Object.values(s.assignments)).size, 3)
    assert.equal(r.reviews.length, 2)
    assert.match(r.reviews[0], /width\.ts.*value = 20/)
    assert.match(r.reviews[0], /height\.ts.*value = 19/)
    assert.match(r.reviews[1], /height\.ts.*value = 20/)
    assert.equal(s.reviews[0].passed, false)
    assert.equal(s.reviews[1].passed, true)
    assert.notEqual(s.reviews[0].subjectHash, s.subjectHash)
    assert.equal(s.reviews[1].subjectHash, s.subjectHash)
    assert.deepEqual(s.reviews[1].authorAttemptIds, [
      s.nodeStates.work1.currentAttemptId,
      s.nodeStates.work2.currentAttemptId,
    ])
    for (const file of files) assert.equal(await readFile(path.join(r.workspacePath, file), 'utf8'), baseline)
  })
}

for (const [count, duplicate] of [
  [2, false],
  [3, true],
] as const) {
  test(`自动组队 / 并行开发要求三个不同模型，缺席或重名不产生调用 ${count}`, async (t) => {
    const r = await room(t, 'collapsed', count, duplicate)
    await assert.rejects(r.launch, { code: 'TEAM_UNAVAILABLE' })
    assert.deepEqual(r.calls, [])
  })
}

test('规划并行的可行性允许展示依赖图，明确指定并行席位仍是硬约束', () => {
  const dependent = '拆分运费计算与发货明细两个模块，汇总明细需复用计价规则。请规划并行开发。'
  assert.equal(parallelRequest(dependent), undefined)
  assert.equal(parallelRequest('先评估并行开发的可行性。'), undefined)
  assert.equal(parallelRequest('请设计并行开发方案，列出依赖。'), undefined)
  assert(parallelRequest('请规划并行开发。必须由两人并行实现。'))
  assert(parallelRequest('请规划并行开发，要求两位工友同时动手。'))
  assert(parallelRequest('先规划并行开发，然后按计划并行开发。'))
  assert(parallelRequest('请安排两个不同模型并行开发，最后独立审核。')?.distinctModels)
})

test('只有当前直接提出的并行开发才绑定路径和并行约束', () => {
  for (const prefix of ['并行开发', '请并行开发', '请用两个不同模型并行开发', '两位并行开发']) {
    const text = `${prefix} src/width.ts 和 src/height.ts`
    assert.deepEqual(executionScope(text).files, files)
    assert(parallelRequest(text))
  }
  for (const text of [
    '不要并行开发 src/width.ts 和 src/height.ts',
    '示例“并行开发 src/width.ts 和 src/height.ts”',
    '修改提示文案为“不同模型并行开发 src/width.ts 和 src/height.ts”',
    '对照 src/width.ts 和 src/height.ts',
    '优化某个并行计算逻辑',
  ]) {
    assert.deepEqual(executionScope(text).files, [])
    assert.equal(parallelRequest(text), undefined)
  }
  assert.deepEqual(executionScope('并行开发 src/width.ts 和 src/height.ts，禁止修改 src/height.ts').files, [
    files[0],
  ])
  assert.deepEqual(executionScope('并行开发 src/width.ts 和 src/height.ts，禁止读取 src/height.ts').files, [])
  assert.deepEqual(executionScope('暂时不要动，等我确认后并行开发 src/width.ts 和 src/height.ts').files, [])
})

test('跨模型按模型身份分配，多个入口同模型仍只占一个席位', () => {
  const ids = ['one', 'two', 'three', 'four']
  const choices = ids.map((agentId, i) => ({ agentId, score: 4 - i, priority: Infinity }))
  const columns = new Map(
    ids.map((id, i) => [id, modelKey(['Vendor/Alpha-high', 'alpha-medium', 'beta', 'gamma'][i])])
  )
  const nodes = [{ duty: 'developer' }, { duty: 'developer' }, { duty: 'reviewer' }] as StepSpec[]
  const picked = matchTeam(
    nodes,
    nodes.map(() => choices),
    { members: ids },
    'two',
    columns
  )
  assert.deepEqual(new Set(picked.map((row) => row.agentId)), new Set(['two', 'three', 'four']))
})

for (const duty of ['review', 'execution'] as const) {
  test(`模拟有价工友以 ${duty} 参与并行开发时核对两次回执与计费`, async (t) => {
    const r = await room(t, 'good', 3, false, duty)
    const { task } = await r.launch()
    const url = `${tasks}/${task.id}`
    const { orchestration: s } = await waitFor(r.request, url, 'awaiting_merge_approval', 20000)
    assert.equal(r.peak(), 2)
    const paid = s.invocations.filter((row: { agentId: string }) => row.agentId === 'dsh')
    assert.deepEqual(
      paid.map((row: { kind: string }) => row.kind),
      [duty, duty]
    )
    const rows = (await r.request(`${url}/ledger`)).ledger.filter(
      (row: { agentId: string }) => row.agentId === 'dsh'
    )
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.equal(row.phase, 'pending_bill')
      assert.equal(row.inputTokens, 30)
      assert.equal(row.outputTokens, 12)
      assert.equal(row.estimatedCny, 0.000096)
    }
  })
}
test('仅两位可用且未要求第三人，保留两项并行开发和人工确认', async (t) => {
  const r = await room(
    t,
    'good',
    2,
    false,
    undefined,
    '请并行开发 src/width.ts 和 src/height.ts，各自把数值改为 20。'
  )
  const { task } = await r.launch()
  const { orchestration: s } = await waitFor(r.request, `${tasks}/${task.id}`, 'awaiting_approval', 6000)
  assert.equal(s.plan.nodes.length, 2)
  assert.equal(new Set(Object.values(s.assignments)).size, 2)
  assert.equal(
    s.plan.nodes.every((node: StepSpec) => node.writeScope.length === 1 && !node.dependsOn.length),
    true
  )
  assert.deepEqual(r.calls, ['planner'])
})
test('纯否定并行命令在规划前停止，保留明确允许的单独修改', async (t) => {
  const negative = '不要并行开发 src/width.ts 和 src/height.ts'
  const r = await room(t, 'good', 3, false, undefined, negative)
  await assert.rejects(r.launch, { code: 'READ_ONLY_INTENT' })
  assert.deepEqual(r.calls, [])
  for (const text of [
    negative,
    '禁止并行开发 a.ts 和 b.ts。',
    '别分工并行开发 a.ts 和 b.ts',
    '暂不并行开发 a.ts、b.ts',
    '不要并行开发 a.ts 和 b.ts，先等一下',
  ]) {
    const scope = executionScope(text)
    assert.notEqual(executionIntent(text).mode, 'edit')
    assert.deepEqual(scope.files, [])
    assert.equal(scope.autoScopeLimit, 0)
    assert.equal(scope.proposeFiles, false)
  }
  const approved = '不要并行，只改 src/width.ts'
  assert.equal(executionIntent(approved).mode, 'edit')
  assert.deepEqual(executionScope(approved).files, [files[0]])
  assert.equal(parallelRequest(approved), undefined)
})
test('使用三个不同的模型并行开发明确绑定两条显式路径', () => {
  const text = '请使用三个不同的模型并行开发 a.ts 和 b.ts，最后给另一位工友复核'
  const scope = executionScope(text)
  assert.deepEqual(scope.files, ['a.ts', 'b.ts'])
  assert.equal(scope.proposeFiles, false)
  assert.equal(scope.autoScopeLimit, 0)
  assert.deepEqual(parallelRequest(text), { distinctModels: true })
  assert.equal(executionIntent(text).requireIndependentReview, true)
})
test('补位与恢复审查不能复用其他开发者的模型', () => {
  const agents = ['alpha', 'beta', 'beta-high', 'gamma'].map<RuntimeMember>((modelId, i) => ({
    agentId: String(i),
    modelId,
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run() {
      throw Error('不应调用')
    },
  }))
  const nodes = ['a', 'b'].map((id) =>
    stepFixture({ id, role: 'developer', writeScope: [`${id}.ts`], dependsOn: [] })
  )
  const job = stateFixture({
    mode: 'smart',
    planVersion: 1,
    selection: { candidates: ['0', '1', '2', '3'], preferred: ['2'] },
    policy: { preference: 'balanced', budgets: {} },
    invocations: [],
    attempts: [],
    assignments: { a: '0', b: '1' },
    plan: { nodes },
    planning: {
      team: {
        mode: 'auto',
        size: 3,
        members: ['0', '1', '2', '3'],
        alternates: ['2', '3'],
        parallelAuthors: { minimum: 2, distinctModels: true },
      },
    },
  })
  assert.equal(replacement(job, nodes[0], 'TIMEOUT', agents)?.agentId, '3')
  const review = stepFixture({
    id: 'review',
    role: 'reviewer',
    independenceRequired: true,
    writeScope: [],
    dependsOn: ['a', 'b'],
  })
  assert.equal(chooseRecoveryReviewer(job, review, agents)?.agentId, '3')
  assert.equal(replacement(job, nodes[0], 'TIMEOUT', agents.slice(0, 3)), undefined)
  assert.equal(chooseRecoveryReviewer(job, review, agents.slice(0, 3)), undefined)
})
