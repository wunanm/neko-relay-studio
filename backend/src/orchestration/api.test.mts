import type { AgentRun } from '../contracts.mjs'
import type { SqlStore } from '../contracts.mjs'
import { tcpPort } from '../tcpPort.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createCatTeam } from './catAgents.mjs'
import { fixture, tasks, waitFor } from './fixture.mjs'

test('创建、暂停、重启、回放、恢复、取消，旧接口不能修改', async (t) => {
  const { input, request, restart } = await fixture(t)
  const { task } = await request(tasks, input, 201)
  const route = `${tasks}/${task.id}`
  const pause = { expectedUpdatedAt: task.updatedAt, idempotencyKey: 'pause' }
  const paused = await request(`${route}/pause`, pause)
  assert.equal(paused.task.orchestration.status, 'paused')
  await restart()
  assert.deepEqual(await request(route), paused)
  assert.deepEqual(await request(`${route}/pause`, pause), paused)
  assert.equal(
    (await request(`${route}/pause`, { ...pause, idempotencyKey: 'other' }, 409)).code,
    'ORCHESTRATION_CONFLICT'
  )
  assert.equal((await request(tasks, { ...input, command: '另一项' }, 409)).code, 'IDEMPOTENCY_KEY_REUSED')
  assert.equal((await request(`tasks/${task.id}/cancel`, {}, 409)).code, 'LEGACY_WRITE_BLOCKED')
  const resumed = await request(`${route}/resume`, {
    expectedUpdatedAt: paused.task.updatedAt,
    idempotencyKey: 'r',
  })
  assert.equal(resumed.task.orchestration.status, 'planning')
  const done = await request(`${route}/cancel`, {
    expectedUpdatedAt: resumed.task.updatedAt,
    idempotencyKey: 'c',
  })
  assert.equal(done.task.orchestration.status, 'cancelled')
  assert.deepEqual(
    done.task.orchestration.events.map((e: { seq: number }) => e.seq),
    [1, 2, 3, 4]
  )
})

test('自定义计划审批绑定哈希，连接信息不含凭据', async (t) => {
  const { request, input } = await fixture(t)
  assert.deepEqual(await request('orchestration/connections'), { connections: [{ connectionId: 'local' }] })
  const customPlan = {
    schemaVersion: 1,
    goal: '检查',
    taskType: 'testing',
    complexity: 'low',
    risk: 'low',
    assumptions: [],
    blockingQuestions: [],
    strategy: 'single',
    acceptanceCriteria: [{ id: 'ac', description: '通过' }],
    nodes: [
      {
        id: 'test',
        role: 'tester',
        goal: '检查',
        capabilities: ['test'],
        difficulty: 'low',
        dependsOn: [],
        deliverables: ['报告'],
        acceptanceIds: ['ac'],
        writeScope: [],
      },
    ],
  }
  const { task } = await request(tasks, { ...input, mode: 'custom', customPlan }, 201)
  const route = `${tasks}/${task.id}/approval`
  const approve = {
    gate: 'plan',
    decision: 'approve',
    planVersion: 1,
    planHash: task.orchestration.planHash,
    expectedUpdatedAt: task.updatedAt,
    idempotencyKey: 'approve',
  }
  await request(route, { ...approve, planHash: 'old' }, 409)
  const { task: queued } = await request(route, approve)
  assert.equal(queued.orchestration.status, 'queued')
  assert.equal(queued.orchestration.approvals.length, 1)
})

test('授权绑定账户，撤销和释放预留共用事务', async (t) => {
  const { input, request } = await fixture(t, {
    allowedKinds: ['unknown_quota'],
    verifyGrant: (_db: unknown, scope: { connection: { accountKey?: string | null } }) => ({
      authorized: scope.connection.accountKey === 'a',
    }),
    releaseUnused: (db: SqlStore) => db.isTransaction,
  })
  const { task } = await request(
    tasks,
    { ...input, unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] } },
    201
  )
  const route = `${tasks}/${task.id}/grants`
  const grant = {
    kind: 'unknown_quota',
    providerId: 'local',
    resourceKeys: ['quota'],
    limits: { maxCalls: 1, maxWallMs: 1000 },
    reason: '试用',
    idempotencyKey: 'grant',
    expectedUpdatedAt: task.updatedAt,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  }
  const connection = { connectionId: 'local', configVersion: 1, accountKey: 'a' }
  await request(route, { ...grant, connection: { ...connection, accountKey: 'b' } }, 403)
  const created = await request(route, { ...grant, connection })
  const id = created.task.orchestration.grants[0].id
  const revoked = await request(`${route}/${id}/revoke`, {
    reason: '结束试用',
    expectedUpdatedAt: created.task.updatedAt,
    idempotencyKey: 'revoke',
  })
  assert.ok(revoked.task.orchestration.grants[0].revokedAt)
})

const offline = {
  agentId: 'demo',
  providerId: 'local',
  modelId: 'demo',
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
}

test('单 Agent 经两次审批交付文档，重试不重复调用，重启保留证据', async (t) => {
  let calls = 0
  const command = '将 Neko 转成大写'
  const { request, input, restart } = await fixture(t, null, {
    localAgents: [
      {
        ...offline,
        async run(req: AgentRun) {
          calls++
          return { status: 'succeeded', summary: req.prompt.split(' ')[1].toUpperCase() }
        },
      },
    ],
    checks: { delivery: (prompt: string, output: string) => prompt === command && output === 'NEKO' },
  })
  const { task } = await request(tasks, { ...input, command, mode: 'single', singleAgent: 'demo' }, 201)
  const route = `${tasks}/${task.id}`
  assert.equal(task.orchestration.status, 'awaiting_approval')
  const approve = {
    gate: 'plan',
    decision: 'approve',
    planVersion: 1,
    planHash: task.orchestration.planHash,
    expectedUpdatedAt: task.updatedAt,
    idempotencyKey: 'plan',
  }
  await request(`${route}/approval`, approve)
  const ready = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(ready.orchestration.documents['result.md'], 'NEKO')
  await request(`${route}/approval`, approve)
  await request(`${route}/approval`, {
    gate: 'merge',
    decision: 'approve',
    idempotencyKey: 'merge',
    expectedUpdatedAt: ready.updatedAt,
    subjectHash: ready.orchestration.subjectHash,
  })
  await restart()
  const {
    task: { orchestration: result },
  } = await request(route)
  assert.equal(calls, 1)
  assert.equal(result.status, 'completed')
  assert.equal(result.invocations.length, 1)
  assert.equal(result.executionLeases[0].status, 'released')
  assert.equal(result.reservations[0].status, 'settled')
  assert.equal(result.evidence[0].subject.treeHash, result.subjectHash)
})

test('执行中暂停，恢复后只验收，不采信 Agent 自报的成功', async (t) => {
  const finish = Promise.withResolvers()
  const { request, input } = await fixture(t, null, {
    localAgents: [
      {
        ...offline,
        run() {
          return finish.promise
        },
      },
    ],
    checks: { delivery: (_: unknown, text: string) => text === '正确答案' },
  })
  const { task } = await request(
    tasks,
    { ...input, mode: 'single', singleAgent: 'demo', approvalPolicy: { plan: 'auto', merge: 'auto' } },
    201
  )
  const route = `${tasks}/${task.id}`
  const running = await waitFor(request, route, 'running')
  await request(`${route}/pause`, { expectedUpdatedAt: running.updatedAt, idempotencyKey: 'p' })
  finish.resolve({ status: 'succeeded', summary: '不合格' })
  const paused = await waitFor(request, route, 'paused')
  assert.equal(paused.orchestration.documents['result.md'], '不合格')
  await request(`${route}/resume`, { expectedUpdatedAt: paused.updatedAt, idempotencyKey: 'r' })
  const failed = await waitFor(request, route, 'failed')
  assert.equal(failed.orchestration.invocations.length, 1)
  assert.equal(failed.orchestration.evidence[0].status, 'failed')
})

test('本机模型沿用 completion HTTP 适配器，记录用量并等待交付审批', async (t) => {
  const requests: unknown[] = []
  const provider = createServer(async (req, res) => {
    let content = ''
    for await (const chunk of req) content += chunk
    requests.push({ path: req.url, ...JSON.parse(content) })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ message: { content: '一份本机交付物' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 13, completion_tokens: 7 },
      })
    )
  })
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', () => resolve(undefined)))
  t.after(() => new Promise((resolve) => provider.close(resolve)))
  const { request, input } = await fixture(
    t,
    null,
    {},
    {
      NEKO_LOCAL_MODEL: 'local-example',
      NEKO_LOCAL_PORT: String(tcpPort(provider)),
    }
  )
  const { agents } = await request('orchestration/registry')
  assert.equal(agents[0].modelId, 'local-example')
  const { task } = await request(
    tasks,
    { ...input, mode: 'single', singleAgent: agents[0].agentId, approvalPolicy: { plan: 'auto' } },
    201
  )
  const route = `${tasks}/${task.id}`
  const ready = await waitFor(request, route, 'awaiting_merge_approval')
  assert.deepEqual(requests, [
    {
      path: '/v1/chat/completions',
      model: 'local-example',
      messages: [{ role: 'user', content: input.command }],
    },
  ])
  assert.deepEqual(ready.orchestration.invocations[0].usage, { input: 13, output: 7 })
  assert.equal(ready.orchestration.documents['result.md'], '一份本机交付物')
  const { task: done } = await request(`${route}/approval`, {
    gate: 'merge',
    decision: 'approve',
    subjectHash: ready.orchestration.subjectHash,
    expectedUpdatedAt: ready.updatedAt,
    idempotencyKey: 'review',
  })
  assert.equal(done.orchestration.status, 'completed')
})

test('百炼使用真实适配器、模拟传输，两个授权都通过才发出一次请求', async (t) => {
  const oldKey = process.env.BAILIAN_API_KEY
  const fetchLocal = globalThis.fetch
  const outbound: { url: string; body: { model: string } }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: { body: string }) => {
    if (new URL(url).hostname === '127.0.0.1') return fetchLocal(url, options)
    outbound.push({ url, body: JSON.parse(options.body) })
    return Response.json({ choices: [{ message: { content: '模拟交付' }, finish_reason: 'stop' }] })
  })
  process.env.BAILIAN_API_KEY = 'fixture-only'
  t.after(() => {
    if (oldKey === undefined) delete process.env.BAILIAN_API_KEY
    else process.env.BAILIAN_API_KEY = oldKey
  })
  const connection = { connectionId: 'b1', accountKey: 'test', configVersion: 1 }
  const allowedKinds = ['unknown_quota', 'unknown_cost']
  const now = Date.now()
  const cap = {
    capId: 'limited',
    amount: 1,
    currency: 'CNY',
    source: 'fixture',
    enforcement: 'gateway',
    verificationMethod: 'test',
    verifiedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 120000).toISOString(),
  }
  const { input, request } = await fixture(t, {
    accounts: [{ ...connection, providerId: 'bailian' }],
    allowedKinds,
    verifyGrant: () => ({ authorized: true, providerSpendCap: cap }),
  })
  const single = {
    ...input,
    mode: 'single',
    singleAgent: 'dsh',
    unknownResources: { grantsAllowed: true, allowedKinds },
  }
  const denied = await request(
    tasks,
    { ...single, idempotencyKey: 'no-grants', approvalPolicy: { plan: 'auto' } },
    201
  )
  const blocked = await waitFor(request, `${tasks}/${denied.task.id}`, 'blocked')
  assert.equal(blocked.orchestration.blockedReason, 'UNKNOWN_RESOURCE_BLOCKED')
  assert.equal(outbound.length, 0)
  const { agents } = await request('orchestration/registry')
  const { task } = await request(tasks, single, 201)
  const route = `${tasks}/${task.id}`
  let expectedUpdatedAt = task.updatedAt
  for (const kind of allowedKinds) {
    const result = await request(`${route}/grants`, {
      kind,
      expectedUpdatedAt,
      idempotencyKey: kind,
      providerId: 'bailian',
      connection,
      resourceKeys: [agents[0].modelId],
      reason: '联调',
      limits: { maxCalls: 1, maxWallMs: 30000 },
      expiresAt: new Date(now + 60000).toISOString(),
      capId: cap.capId,
    })
    expectedUpdatedAt = result.task.updatedAt
  }
  await request(`${route}/approval`, {
    expectedUpdatedAt,
    idempotencyKey: 'approve',
    gate: 'plan',
    decision: 'approve',
    planVersion: 1,
    planHash: task.orchestration.planHash,
  })
  const ready = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(outbound.length, 1)
  assert.equal(outbound[0].url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
  assert.equal(outbound[0].body.model, agents[0].modelId)
  assert.equal(ready.orchestration.documents['result.md'], '模拟交付')
  assert.equal(ready.orchestration.reservations[2].status, 'pending_settlement')
  assert.ok(!JSON.stringify(ready).includes('fixture-only'))
})

test('双 Agent 退回、返工、复审，保留每次调用和对应版本', async (t) => {
  const prompts: string[] = []
  const agent = (agentId: string, answers: string[]) => ({
    ...offline,
    agentId,
    structuredReview: true,
    async run(req: AgentRun) {
      prompts.push(req.prompt)
      return { status: 'succeeded', summary: answers.shift(), usage: { input: 10, output: 2 } }
    },
  })
  const { input, request } = await fixture(t, null, {
    localAgents: [
      agent('author', ['draft-one', 'final-two']),
      agent('critic', [
        JSON.stringify({
          quote: 'draft-one',
          reading: 'old title',
          conflictingReading: 'wrong subject',
          issue: 'update title',
          previousResolved: null,
        }),
        JSON.stringify({
          quote: 'final-two',
          reading: 'new title',
          conflictingReading: null,
          issue: null,
          previousResolved: true,
        }),
      ]),
    ],
    checks: { delivery: (_: unknown, result: string) => result === 'final-two' },
  })
  const body = {
    ...input,
    mode: 'custom',
    collaboration: { author: 'author', reviewer: 'critic', maxReworks: 1 },
    approvalPolicy: { plan: 'auto', merge: 'auto' },
    budgets: { maxCalls: 4 },
  }
  const { task } = await request(tasks, body, 201)
  const route = `${tasks}/${task.id}`
  const { orchestration: state } = await waitFor(request, route, 'completed')
  assert.deepEqual(
    state.invocations.map((i: { agentId: string }) => i.agentId),
    ['author', 'critic', 'author', 'critic']
  )
  assert.match(prompts[1], /draft-one/)
  assert.match(prompts[2], /update title/)
  assert.match(prompts[3], /final-two/)
  assert.match(prompts[3], /update title/)
  assert.match(prompts[2], /wrong subject/)
  assert.match(prompts[3], /wrong subject/)
  assert.equal(state.reviews[0].reason, 'update title')
  assert.doesNotMatch(prompts[3], /draft-one/)
  assert.equal(state.reviews[1].previousResolved, true)
  assert.equal(state.reviews[1].quote, 'final-two')
  assert.equal(state.documents['result.md'], 'final-two')
  assert.deepEqual(
    state.reviews.map((r: { passed: boolean }) => r.passed),
    [false, true]
  )
  assert.notEqual(state.reviews[0].subjectHash, state.reviews[1].subjectHash)
  assert.equal(state.reviews[1].subjectHash, state.subjectHash)
  assert.equal(state.executionLeases.filter((l: { status: string }) => l.status === 'released').length, 4)
  assert.equal(state.reservations.filter((r: { status: string }) => r.status === 'settled').length, 4)
  assert.equal((await request(`${route}/ledger`)).ledger.length, 4)
  await request(
    tasks,
    { ...body, idempotencyKey: 'self', collaboration: { author: 'critic', reviewer: 'critic' } },
    400
  )
})

test('猫猫共享周额度，审查人无额度时不派单，有额度时可独立审查', async (t) => {
  const reviewer = 'neko:gemini-4-neon-medium'
  for (const left of [0, 70]) {
    let drafts = 0
    const cats = createCatTeam({
      detect: async () => ({ neko: true }),
      models: async () => [{ id: reviewer }],
      quota: async () => ({
        text:
          'Gemini Models\tFive Hour Limit Remaining\t100%\n' +
          'Gemini Models\tWeekly Limit Remaining\t' +
          left +
          '%',
      }),
      invoke: async ({ model, handoffPrompt, textOnly }) => {
        assert.equal(model, reviewer)
        assert.equal(textOnly, true)
        assert.match(handoffPrompt, /draft-for-review/)
        return { rawResponse: 'PASS', usage: { input: 50, output: 1 } }
      },
    })
    const author = {
      ...offline,
      agentId: 'author',
      async run() {
        drafts++
        return { status: 'succeeded', summary: 'draft-for-review' }
      },
    }
    const { input, request } = await fixture(t, null, { localAgents: [author, ...cats.members] })
    const { task } = await request(
      tasks,
      {
        ...input,
        mode: 'custom',
        collaboration: { author: 'author', reviewer },
        approvalPolicy: { plan: 'auto' },
      },
      201
    )
    const { orchestration: state } = await waitFor(
      request,
      `${tasks}/${task.id}`,
      left ? 'awaiting_merge_approval' : 'blocked'
    )
    assert.equal(drafts, left ? 1 : 0)
    if (left) assert.equal(state.reviews[0].passed, true)
    else assert.equal(state.blockedReason, 'NEKO_WEEKLY_LIMIT')
  }
})

test('审查拒绝不能覆盖原文或放行，预算不足不启动第一轮', async (t) => {
  const { input, request } = await fixture(t, null, {
    localAgents: [
      { ...offline, agentId: 'a', run: async () => ({ status: 'succeeded', summary: 'wrong' }) },
      { ...offline, agentId: 'b', run: async () => ({ status: 'succeeded', summary: 'REVISE: incorrect' }) },
    ],
  })
  const body = {
    ...input,
    mode: 'custom',
    collaboration: { author: 'a', reviewer: 'b' },
    approvalPolicy: { plan: 'auto' },
  }
  const { task } = await request(tasks, body, 201)
  const returned = await waitFor(request, `${tasks}/${task.id}`, 'needs_revision')
  const state = returned.orchestration
  assert.equal(returned.stage, 'IN_REVIEW')
  assert.equal(state.failureReason, undefined)
  assert.equal(state.nodeStates.review.status, 'succeeded')
  assert.equal(state.reviews.at(-1).reason, 'incorrect')
  assert.equal(
    (await request(tasks)).tasks.find((row: { id: string }) => row.id === task.id).status,
    'needs_revision'
  )
  assert.equal(state.documents['result.md'], 'wrong')
  assert.equal(state.invocations.length, 2)
  const small = await request(tasks, { ...body, budgets: { maxCalls: 1 }, idempotencyKey: 'small' }, 201)
  const blocked = await waitFor(request, `${tasks}/${small.task.id}`, 'blocked')
  assert.equal(blocked.orchestration.invocations.length, 0)
})
