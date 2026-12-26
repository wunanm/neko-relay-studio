import { taskFixture } from './sparseFixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, tasks, waitFor } from './fixture.mjs'
import { summarize, samplesFor, dimensions } from './experience.mjs'
import { assignFixture as assignPlan } from './assignmentFixture.mjs'

const done = (summary: string, input = 80) => ({ status: 'succeeded', summary, usage: { input, output: 20 } })
const draft = {
  deliverable: 'project',
  strategy: 'single',
  taskType: 'feature_development',
  difficulty: 'low',
  why: '单文件',
  acceptance: ['标题含完成数'],
  steps: [{ goal: '写出标题', files: ['title.json'] }],
  cases: [
    {
      criterion: 1,
      title: '完成数',
      kind: 'json',
      file: 'title.json',
      input: '["title"]',
      expected: '"已完成 3 项"',
    },
  ],
}
const actor = (agentId: string) => ({
  agentId,
  modelId: agentId,
  modelVersion: 'v1',
  configVersion: 7,
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  run: async ({ kind }: { kind?: string }) =>
    kind === 'planner'
      ? done(JSON.stringify(draft))
      : done('<<<FILE: title.json>>>\n{"title":"已完成 3 项"}\n<<<END_FILE>>>'),
})

test('真实验收积累、冷启动、版本隔离、暂停、重算与重置，旧任务重放不重复计分', async (t) => {
  const a = actor('a'),
    b = actor('b')
  const { request, input, restart } = await fixture(t, null, { localAgents: [a, b] })
  const endpoint = 'orchestration/experience'
  const settings = async (action: string, confirmed?: boolean) =>
    request(endpoint, { action, confirmed, expectedRevision: (await request(endpoint)).revision })
  let serial = 0
  async function start(ids: string[]) {
    const body = {
      ...input,
      mode: 'smart',
      selection: { candidates: ids },
      planning: { proposeFiles: true, generateTests: true },
      automation: { maxReworks: 1, autoDeliver: true },
      idempotencyKey: String(++serial),
    }
    const { task } = await request(tasks, body, 201)
    const route = `${tasks}/${task.id}`
    const cur = await waitFor(request, route, 'awaiting_approval')
    const approval = {
      gate: 'plan',
      decision: 'approve',
      expectedUpdatedAt: cur.updatedAt,
      idempotencyKey: 'ok',
      planVersion: 1,
      planHash: cur.orchestration.planHash,
    }
    const approve = () => request(`${route}/approval`, approval)
    return {
      state: cur.orchestration,
      finish: async () => {
        await approve()
        await waitFor(request, route, 'completed')
        await approve()
      },
    }
  }
  for (let i = 0; i < 2; i++) await (await start(['b'])).finish()
  const cold = await start(['a', 'b'])
  assert.equal(cold.state.assignments.respond, 'a')
  assert.equal(
    cold.state.decisions.at(-1).candidates.find((c: { agentId: string }) => c.agentId === 'b').historySource,
    'low'
  )
  await (await start(['b'])).finish()
  await restart()
  const profile = (await request(endpoint)).profiles.find((p: { role: string }) => p.role === 'developer')
  assert.equal(profile.tasks, 3)
  assert.equal(profile.first, 3)
  assert.equal(profile.medianTokens, 100)
  assert.equal(profile.recent.length, 3)
  assert.ok(
    profile.recent.every(
      (r: { source: string; evidenceId: string; outcome: string }) =>
        r.source === 'node_test' && r.evidenceId && r.outcome === 'passed'
    )
  )
  assert.ok(profile.history > 0.5)
  const learned = await start(['a', 'b'])
  assert.equal(learned.state.assignments.respond, 'b')
  assert.equal(learned.state.decisions.at(-1).candidates[0].tasks, 3)
  b.configVersion = 8
  assert.equal((await start(['a', 'b'])).state.assignments.respond, 'a')
  b.configVersion = 7
  await settings('disable')
  const fixed = await start(['a', 'b'])
  assert.equal(fixed.state.assignments.respond, 'a')
  await fixed.finish()
  await settings('enable')
  const rebuilt = await settings('rebuild')
  assert.deepEqual(
    rebuilt.profiles.filter((p: { role: string }) => p.role === 'developer'),
    [profile]
  )
  await request(endpoint, { action: 'reset', expectedRevision: rebuilt.revision }, 400)
  assert.deepEqual((await settings('reset', true)).profiles, [])
  await restart()
  assert.deepEqual((await settings('rebuild')).profiles, [])
  assert.equal((await start(['a', 'b'])).state.assignments.respond, 'a')
  await request(endpoint, { action: 'disable', expectedRevision: rebuilt.revision }, 409)
  assert.equal((await request(endpoint)).enabled, true)
})

test('基础设施、无证据交付和取消不计质量，重复返工不能凑足独立任务数', () => {
  const node = { id: 'job', role: 'developer', difficulty: 'high', writeScope: ['a.js'] }
  const plan = { nodes: [node], taskType: 'bug_fix' }
  const calls = [
    'QUOTA_EXHAUSTED',
    'NETWORK_ERROR',
    null,
    null,
    'INVALID_SYNTAX',
    'INVALID_SYNTAX',
    'INVALID_SYNTAX',
  ].map((reason, i) => ({
    id: `call${i}`,
    attemptId: `a${i}`,
    agentId: 'local',
    status: i === 2 ? 'cancelled' : reason ? 'failed' : 'succeeded',
    nodeId: 'job',
    planVersion: 1,
    reason,
    providerCallState: i < 2 ? 'definitely_not_executed' : 'executed',
  }))
  const s = {
    status: 'completed',
    plan,
    planVersion: 1,
    nodeStates: { job: { status: 'succeeded', currentAttemptId: 'a3' } },
    invocations: calls,
    attempts: calls.map((c) => ({ ...c, id: c.attemptId })),
  }
  const rows = samplesFor(taskFixture({ id: 'one', orchestration: s }), 0)
  const stats = summarize(rows)
  assert(stats)
  assert.deepEqual(
    [stats.infrastructure, stats.cancelled, stats.unverified, stats.samples, stats.tasks],
    [2, 1, 1, 3, 1]
  )
  assert.equal(stats.history, null)
  assert.equal(stats.medianTokens, null)
  assert.notDeepEqual(
    dimensions(actor('b'), node, plan),
    dimensions({ ...actor('b'), modelVersion: 'v2' }, node, plan)
  )
})

test('多人成果按具体用例归因，返工保留失败，失效通过和无关成员不获分', () => {
  const plan = {
    taskType: 'testing',
    nodes: ['left', 'right'].map((id) => ({ id, role: 'developer', writeScope: [`${id}.js`] })),
  }
  const evidence = ['failed', 'passed', 'passed'].map((status, i) => ({
    id: `e${i}`,
    gateId: 'node_test',
    planVersion: 1,
    subject: { treeHash: 'current' },
    source: 'engine',
    kind: 'automated_test',
    validity: i === 2 ? 'valid' : 'superseded',
    status,
  }))
  const attempts = ['left', 'right', 'left'].map((nodeId, i) => ({
    id: `a${i}`,
    agentId: nodeId,
    nodeId,
    planVersion: 1,
    observations: [{ planVersion: 1, evidenceId: `e${i}`, file: `${nodeId}.js`, status: evidence[i].status }],
  }))
  const invocations = attempts.map((a) => ({ ...a, attemptId: a.id, status: 'succeeded' }))
  const s = {
    plan,
    planVersion: 1,
    status: 'completed',
    invocations,
    attempts,
    evidence,
    subjectHash: 'current',
    nodeStates: {
      left: { currentAttemptId: 'a2', status: 'succeeded' },
      right: { currentAttemptId: 'a1', status: 'succeeded' },
    },
  }
  const rows = samplesFor(taskFixture({ id: 'split', orchestration: s }), 0)
  assert.deepEqual(
    rows.map((r) => r.outcome),
    ['failed', 'unverified', 'passed']
  )
  assert.equal(summarize(rows.filter((r) => r.agentId === 'left'))?.assisted, 1)
  s.subjectHash = 'changed'
  assert.equal(samplesFor(taskFixture({ id: 'split', orchestration: s }), 0)[2].outcome, 'unverified')
})

test('四种偏好共用硬约束，保留配置、数据来源、用时和排除依据', () => {
  const plan = { nodes: [{ id: 'job', role: 'developer', capabilities: ['text'] }] }
  const pool = ['author', 'quick', 'out', 'empty'].map((name, i) => ({
    ...actor(name),
    health: { status: 'available', remaining: i === 3 ? 0 : 60 },
    metrics: { developer: { capability: i === 0 ? 0.95 : 0.6 } },
    experienceFor: () => ({
      enabled: true,
      profile: { tasks: 8, timedTasks: 8, medianMs: i === 0 ? 8000 : 2000, history: i === 0 ? 0.85 : 0.52 },
    }),
  }))
  const select = (preference: string, preferred: string[] = []) =>
    assignPlan(
      plan,
      {
        selection: { preferred, candidates: ['author', 'quick', 'empty'] },
        planVersion: 0,
        policy: { preference },
      },
      pool
    ).decisions[0]
  const choices = ['balanced', 'quality', 'economy', 'speed'].map((p) => select(p))
  for (const d of choices) {
    assert.deepEqual(
      d.excluded.map((c: { agentId: string }) => c.agentId),
      ['out', 'empty']
    )
    assert.equal(d.candidates.length, 2)
    assert.equal(d.candidates[0].historySource, 'observed')
    assert.ok(Math.abs(Object.values<number>(d.candidates[0].effective).reduce((a, b) => a + b) - 1) < 1e-9)
  }
  assert.equal(choices[1].agentId, 'author')
  assert.equal(choices[3].agentId, 'quick')
  assert.equal(select('quality', ['out', 'empty', 'quick']).agentId, 'quick')
  assert.equal(
    new Set(choices.map((d) => d.candidates.find((c: { agentId: string }) => c.agentId === 'author')?.score))
      .size,
    4
  )
})

test('economy uses observed rework as a bounded adjustment and preserves explicit preferences', () => {
  const plan = { nodes: [{ id: 'job', role: 'developer', capabilities: ['text'] }] }
  const pool = ['a', 'b'].map((id, i) => ({
    ...actor(id),
    health: { status: 'available', remaining: 60 },
    experienceFor: () => ({
      enabled: true,
      profile: {
        tasks: 10,
        items: 10,
        firstItems: i ? 10 : 3,
        tokenTasks: 10,
        medianTokens: 100,
        history: 0.7,
      },
    }),
  }))
  const choose = (preference: string, preferred: string[] = []) =>
    assignPlan(
      plan,
      { selection: { preferred, candidates: ['a', 'b'] }, planVersion: 0, policy: { preference } },
      pool
    ).decisions[0]
  assert.equal(choose('balanced').agentId, 'a')
  assert.equal(choose('economy').agentId, 'b')
  assert.equal(choose('economy', ['a']).agentId, 'a')
})

test('a lower token median cannot buy priority over proven first-pass quality', () => {
  const plan = { nodes: [{ id: 'job', role: 'developer', capabilities: ['text'] }] }
  const pool = ['a', 'b'].map((id, i) => ({
    ...actor(id),
    health: { status: 'available', remaining: 60 },
    experienceFor: () => ({
      enabled: true,
      profile: {
        tasks: 12,
        items: 12,
        firstItems: i ? 11 : 3,
        tokenTasks: 12,
        medianTokens: i ? 1200 : 10,
        history: i ? 0.78 : 0.33,
      },
    }),
  }))
  const result = assignPlan(
    plan,
    {
      selection: { preferred: [], candidates: ['a', 'b'] },
      planVersion: 0,
      policy: { preference: 'economy' },
    },
    pool
  ).decisions[0]
  assert.equal(result.agentId, 'b')
})

test('invalid reviewer receipts affect availability scoring only after distinct tasks, never count as quality', () => {
  const row = {
    taskId: 'a',
    outcome: 'unverified',
    group: { role: 'reviewer' },
    reviewUsable: false,
  } as Parameters<typeof summarize>[0][number]
  const first = summarize([row, row, row])
  assert(first)
  assert.equal(first.reviewTasks, undefined)
  const group = summarize([row, row, { ...row, taskId: 'b', reviewUsable: true }, { ...row, taskId: 'c' }])
  assert(group)
  assert.equal(group.reviewTasks, 3)
  assert.equal(group.reviewFailures, 2)
  assert.equal(group.history, null)
  assert.equal(group.samples, 0)
})

test('only observed protocol errors affect independent reviewer ranking, never when learning is paused', () => {
  const plan = { nodes: [{ id: 'audit', role: 'reviewer', capabilities: ['text'] }] }
  const choose = (enabled: boolean) =>
    assignPlan(
      plan,
      { selection: { preferred: [] }, planVersion: 0, policy: { preference: 'balanced' } },
      ['a', 'b'].map((agentId, i) => ({
        ...actor(agentId),
        experienceFor: () => ({ enabled, profile: { reviewTasks: 4, reviewFailures: i ? 0 : 3 } }),
      }))
    ).assignments.audit
  assert.equal(choose(false), 'a')
  assert.equal(choose(true), 'b')
})
