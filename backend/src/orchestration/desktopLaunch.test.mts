import type { AgentRun } from '../contracts.mjs'
import type { SqlStore } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, readFile, mkdir, rename } from 'node:fs/promises'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mts'
import { firstPlanApproval } from './desktopLaunch.mts'
import { DatabaseSync } from 'node:sqlite'

const policy = {
  approvalPolicy: { plan: 'required', merge: 'required' },
  budgets: { maxCalls: 4, maxWallMs: 120000 },
}
const reply = (summary: string) => ({ status: 'succeeded', summary, usage: { input: 20, output: 15 } })
const member = (run: unknown, extra = {}) => ({
  agentId: 'writer',
  modelId: 'demo',
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  run,
  ...extra,
})
import { taskFixture } from './sparseFixture.mts'
const submit = (desktopProject: Awaited<ReturnType<typeof fixture>>['desktopProject'], body: object) =>
  desktopProject({ action: 'launch', body: { ...policy, ...body } })
const one = { mode: 'single', singleAgent: 'writer' }
const spec = { mode: 'custom', project: { strategy: 'single', members: ['writer'], files: ['main.mjs'] } }
const smart = { mode: 'smart', selection: { candidates: ['writer'] } }
const plan = {
  deliverable: 'text',
  strategy: 'single',
  taskType: 'docs',
  difficulty: 'low',
  why: '一句话',
  acceptance: ['说明原因'],
  steps: [{ goal: '说明原因', files: [] }],
}
const file = '<<<FILE: main.mjs>>>\nexport default 2\n<<<END_FILE>>>'
const demo = async (t: import('node:test').TestContext, run: unknown) =>
  fixture(t, null, { localAgents: [member(run)] })

test('desktop text starts once and returns a receipt without approving its own content', async (t) => {
  let calls = 0
  const command = `${'甲'.repeat(65535)}乙`
  const { input, desktopProject, request, restart } = await demo(t, (req: AgentRun) => {
    calls++
    assert.match(req.prompt, /甲乙/)
    return reply('回答')
  })
  const body = { ...input, ...one, command }
  const { task } = await submit(desktopProject, body)
  assert.equal(task.orchestration.status, 'queued')
  assert.equal(task.orchestration.events.at(-1).kind, 'autoApprovedPlan')
  const route = `${tasks}/${task.id}`
  const finished = await waitFor(request, route, 'completed')
  const s = finished.orchestration
  assert.equal(s.documents['result.md'], '回答')
  assert.deepEqual(
    s.approvals.map((a: { gate: unknown; approvedBy: unknown }) => [a.gate, a.approvedBy]),
    [['plan', 'desktop-launch']]
  )
  assert.equal(s.acceptance[0].status, 'received')
  assert.equal(s.evidence[0].kind, 'non_empty_check')
  await restart()
  assert.equal((await submit(desktopProject, body)).task.id, task.id)
  assert.equal((await request(route)).task.orchestration.status, 'completed')
  assert.equal(calls, 1)
  await assert.rejects(
    submit(desktopProject, { ...body, command: `${command}x`, idempotencyKey: 'tooLong' }),
    { code: 'INVALID_TASK' }
  )
})

test('ordinary HTTP and desktop manual submissions remain pending, spoofed launch is forbidden', async (t) => {
  const { input, desktopProject, request } = await demo(t, () => assert.fail('no call'))
  const body = { ...input, ...one, ...policy }
  assert.equal((await request(tasks, { ...body, launch: 'first-plan' }, 403)).code, 'DESKTOP_LAUNCH')
  const { task } = await request(tasks, body, 201)
  assert.equal(task.orchestration.status, 'awaiting_approval')
  await assert.rejects(submit(desktopProject, { ...input, ...spec, automation: { autoDeliver: true } }), {
    code: 'REVIEW_PLAN',
  })
  await assert.rejects(submit(desktopProject, { ...input, ...smart, planning: { native: true } }), {
    code: 'REVIEW_PLAN',
  })
  for (const planning of [{ live: {} }, { mcp: { tool: 'write' } }, { pytest: true }, { adapter: 'rust' }]) {
    await assert.rejects(submit(desktopProject, { ...input, ...smart, planning }), { code: 'REVIEW_PLAN' })
  }
  assert.equal((await request(tasks)).tasks.length, 1)
})

test('smart text approves and queues in the planner result transaction', async (t) => {
  const calls: unknown[] = []
  const { input, desktopProject, request } = await demo(t, (req: { kind: string }) => {
    calls.push(req.kind)
    return reply(req.kind === 'planner' ? JSON.stringify(plan) : '短文')
  })
  const { task } = await submit(desktopProject, { ...input, ...smart })
  const result = await waitFor(request, `${tasks}/${task.id}`, 'completed')
  const events = result.orchestration.events
  const index = events.findIndex((e: { kind: string }) => e.kind === 'autoApprovedPlan')
  assert.equal(events[index - 1].kind, 'result')
  assert.equal(events[index - 1].at, events[index].at)
  assert.equal(events[index].payload.status, 'queued')
  assert.deepEqual(calls, ['planner', 'execution'])
  assert.equal(result.orchestration.documents['result.md'], '短文')
})

test('snapshot launch reads only authorized inputs and still requires a matching merge approval', async (t) => {
  const { input, desktopProject, request } = await demo(t, () => reply(file))
  const name = path.join(input.workspacePath, 'main.mjs')
  await writeFile(name, 'export default 1')
  const { task } = await submit(desktopProject, { ...input, ...spec })
  const route = `${tasks}/${task.id}`
  const pending = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(await readFile(name, 'utf8'), 'export default 1')
  const approve = {
    decision: 'approve',
    gate: 'merge',
    subjectHash: pending.orchestration.subjectHash,
    expectedUpdatedAt: pending.updatedAt,
    idempotencyKey: 'merge',
  }
  await request(`${route}/approval`, { ...approve, subjectHash: 'stale' }, 409)
  assert.equal(await readFile(name, 'utf8'), 'export default 1')
  const done = await request(`${route}/approval`, approve)
  assert.equal(done.task.orchestration.status, 'completed')
  assert.equal((await readFile(name, 'utf8')).trim(), 'export default 2')
})

test('a planner cannot implicitly disclose an existing unselected file, even on replay', async (t) => {
  let calls = 0
  const proposal = {
    ...plan,
    deliverable: 'project',
    taskType: 'feature_development',
    steps: [{ goal: '写代码', files: ['main.mjs'] }],
  }
  const { input, desktopProject, request, restart } = await demo(t, () => {
    calls++
    return reply(JSON.stringify(proposal))
  })
  await writeFile(path.join(input.workspacePath, 'main.mjs'), 'export default 3')
  const body = { ...input, ...smart, planning: { proposeFiles: true } }
  const { task } = await submit(desktopProject, body)
  const route = `${tasks}/${task.id}`
  for (let i = 0; i < 100; i++) {
    if ((await request(route)).task.orchestration.launch.reason) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const s = (await request(route)).task.orchestration
  assert.equal(s.launch.reason, 'REVIEW_PLAN')
  assert.equal(s.status, 'awaiting_approval')
  assert.equal(s.project.source, undefined)
  await restart()
  await submit(desktopProject, body)
  assert.equal((await request(route)).task.orchestration.status, 'awaiting_approval')
  assert.equal(calls, 1)
})

test('no automatic approval for replay, second plans or interrupted planning', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const first = firstPlanApproval({
      prepareProject: () => assert.fail('unexpected project'),
      members: () => assert.fail('unexpected members'),
      store: { channel: assert.fail },
      resources: undefined,
    })
    for (const change of [
      { launch: { autoStart: true, startedAt: 'earlier' } },
      { planVersion: 2 },
      { replans: [{}] },
      { status: 'paused' },
      { launch: {} },
    ]) {
      const task = taskFixture({
        orchestration: {
          status: 'awaiting_approval',
          launch: { autoStart: true },
          planVersion: 1,
          ...change,
        },
      })
      assert.equal(first.approve(task, 'later', db), task.orchestration)
    }
  } finally {
    db.close()
  }
})

test('desktop native project binds memory and a Node test, checks rename consent at merge', async (t) => {
  const proposal = {
    ...plan,
    strategy: 'team',
    deliverable: 'project',
    taskType: 'integration',
    steps: [{ slot: 1, duty: 'developer', files: ['old.mjs', 'main.mjs'], goal: '实现导出', after: [] }],
  }
  let calls = 0
  const { input, desktopProject, request, restart } = await fixture(t, null, {
    localAgents: [
      member(() => reply(JSON.stringify(proposal)), {
        async runNative({ native }: { native: { workspacePath: string; onThread: (id: string) => void } }) {
          calls++
          assert.notEqual(native.workspacePath, root)
          native.onThread('private')
          await rename(
            path.join(native.workspacePath, 'old.mjs'),
            path.join(native.workspacePath, 'main.mjs')
          )
          await writeFile(path.join(native.workspacePath, 'main.mjs'), 'export default 2')
          return reply('已更新')
        },
      }),
    ],
  })
  const root = path.join(input.workspacePath, 'project')
  await mkdir(root)
  await writeFile(path.join(root, 'old.mjs'), 'export default 1')
  await writeFile(
    path.join(root, 'main.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import value from './main.mjs'; test('main', () => assert.equal(value, 2))"
  )
  const {
    notes: [note],
  } = await request('orchestration/memory', {
    workspacePath: root,
    action: 'save',
    version: 0,
    text: '保留默认导出',
  })
  const body = {
    ...input,
    ...smart,
    workspacePath: root,
    planning: {
      native: true,
      engineering: true,
      files: ['old.mjs', 'main.mjs'],
      test: 'main.test.mjs',
      fileOps: [{ kind: 'rename', from: 'old.mjs', to: 'main.mjs' }],
    },
    memory: { ids: [note.id], version: 1 },
    automation: { maxReworks: 2, autoDeliver: false },
    team: { mode: 'fixed', roles: { writer: 'developer' }, size: 1, parallelism: 1, alternates: [] },
  }
  const { task } = await submit(desktopProject, body)
  const route = `${tasks}/${task.id}`
  const ready = await waitFor(request, route, 'awaiting_merge_approval', 30000)
  const s = ready.orchestration
  assert.equal(s.memory.notes[0].id, note.id)
  assert.equal(s.testResult.status, 'passed')
  assert.ok(s.events.some((e: { payload: { status: string } }) => e.payload.status === 'running'))
  assert.equal(s.approvals.length, 1)
  assert.equal(s.approvals[0].approvedBy, 'desktop-launch')
  await assert.rejects(
    desktopProject({
      action: 'approval',
      id: task.id,
      body: {
        gate: 'merge',
        decision: 'approve',
        expectedUpdatedAt: ready.updatedAt,
        subjectHash: s.subjectHash,
        idempotencyKey: 'not-yet',
      },
    }),
    { code: 'FILE_OPERATION_CONSENT' }
  )
  assert.equal(await readFile(path.join(root, 'old.mjs'), 'utf8'), 'export default 1')
  await assert.rejects(readFile(path.join(root, 'main.mjs')), { code: 'ENOENT' })
  await restart()
  await submit(desktopProject, body)
  assert.equal((await request(route)).task.orchestration.status, 'awaiting_merge_approval')
  assert.equal(calls, 1)
})

test('a plan beyond the confirmed budget stops before execution', async (t) => {
  const { request, input, desktopProject } = await fixture(t, null, {
    localAgents: ['a', 'b'].map((agentId) =>
      member(
        ({ kind }: AgentRun) => {
          assert.equal(kind, 'planner')
          return reply(JSON.stringify({ ...plan, strategy: 'relay', steps: [...plan.steps, ...plan.steps] }))
        },
        { agentId }
      )
    ),
  })
  const { task } = await submit(desktopProject, {
    ...input,
    mode: 'smart',
    selection: { candidates: ['a', 'b'] },
    budgets: { maxCalls: 2, maxWallMs: 60000 },
  })
  const pending = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_approval')
  assert.equal(pending.orchestration.launch.reason, 'BUDGET_EXCEEDED')
  assert.equal(pending.orchestration.invocations.length, 1)
  assert.equal(pending.orchestration.approvals.length, 0)
})

test('other priced drivers use their own confirmed rates and roll back denied grants', async (t) => {
  let allowed = false
  const connection = { connectionId: 'example', accountKey: 'test-account', configVersion: 4 }
  const billingRates = { input: 3, output: 13, source: 'test', currency: 'CNY' }
  const allowedKinds = ['unknown_quota']
  const { request, input, desktopProject } = await fixture(
    t,
    {
      allowedKinds,
      verifyGrant(db, scope) {
        assert.ok(db.isTransaction)
        assert.equal(scope.providerId, 'example')
        assert.deepEqual(scope.connection, connection)
        assert.deepEqual(scope.resourceKeys, ['demo'])
        return { authorized: allowed }
      },
    },
    {
      localAgents: [
        member(() => reply('完成'), {
          providerId: 'example',
          connection,
          current: () => true,
          metered: true,
          priced: true,
          billingRates,
        }),
      ],
    }
  )
  const body = {
    ...input,
    ...one,
    budgets: { maxCalls: 1, maxWallMs: 60000, maxCost: { currency: 'CNY', amount: 0.08 } },
    unknownResources: { grantsAllowed: true, allowedKinds },
  }
  const denied = (await submit(desktopProject, body)).task.orchestration
  assert.equal(denied.status, 'awaiting_approval')
  assert.equal(denied.launch.reason, 'UNKNOWN_RESOURCE_BLOCKED')
  assert.equal(denied.grants.length, 0)
  assert.equal(denied.approvals.length, 0)
  assert.equal(denied.launch.startedAt, undefined)
  allowed = true
  const { task } = await submit(desktopProject, { ...body, idempotencyKey: 'allowed' })
  const done = await waitFor(request, `${tasks}/${task.id}`, 'completed')
  assert.deepEqual(done.orchestration.invocations[0].quote.rates, billingRates)
  assert.equal(done.orchestration.grants[0].scope.providerId, 'example')
  assert.equal(done.orchestration.grants[0].limits.maxCalls, 1)
  assert.equal(done.orchestration.grants[0].limits.maxWallMs, 60000)
})
test('desktop metered launch grants only the selected task, verifies the account and keeps settlement independent', async (t) => {
  let calls = 0
  let verified = 0
  const account = { connectionId: 'fixture', accountKey: 'fixture-account', configVersion: 1 }
  const allowedKinds = ['unknown_quota']
  const { request, input, desktopProject } = await fixture(t, {
    accounts: [{ providerId: 'bailian', ...account }],
    allowedKinds,
    direct: {
      modelId: 'demo',
      invoke: async ({ onRequestId }: { onRequestId: (arg1: string) => void }) => {
        calls++
        onRequestId('demo')
        return { rawResponse: '完成', receipt: 'demo-receipt', usage: { input: 11, output: 2 } }
      },
    },
    verifyGrant(
      db: SqlStore,
      scope: { connection: unknown },
      kind: string,
      _: unknown,
      budgets: { maxCost?: { amount: number } }
    ) {
      verified++
      assert(db.isTransaction)
      assert.deepEqual(scope.connection, account)
      assert.equal(kind, 'unknown_quota')
      assert.equal(budgets.maxCost?.amount, 0.05)
      return { authorized: true }
    },
  })
  const body = {
    ...input,
    mode: 'single',
    singleAgent: 'dsh',
    budgets: { maxCalls: 1, maxWallMs: 60000, maxCost: { currency: 'CNY', amount: 0.05 } },
    unknownResources: { grantsAllowed: true, allowedKinds },
  }
  await assert.rejects(submit(desktopProject, { ...body, budgets: policy.budgets }), { code: 'REVIEW_PLAN' })
  assert.equal(verified, 0)
  const { task } = await submit(desktopProject, body)
  const route = `${tasks}/${task.id}`
  const finished = await waitFor(request, route, 'completed')
  assert.equal(finished.orchestration.grants.length, 1)
  assert.equal(finished.orchestration.grants[0].limits.maxCalls, 1)
  assert.equal(finished.orchestration.grants[0].scope.taskId, task.id)
  assert(verified > 0)
  assert.equal(calls, 1)
  assert.equal((await request(`${route}/ledger`)).ledger[0].phase, 'pending_bill')
})

test('smart project can propose a new file without reading a pre-existing file or writing before merge', async (t) => {
  const proposal = {
    ...plan,
    deliverable: 'project',
    taskType: 'feature_development',
    steps: [{ goal: '新建模块', files: ['main.mjs'] }],
  }
  const { input, desktopProject, request } = await demo(t, (req: { kind: string }) =>
    reply(req.kind === 'planner' ? JSON.stringify(proposal) : file)
  )
  const body = { ...input, ...smart, planning: { proposeFiles: true } }
  const { task } = await submit(desktopProject, body)
  const next = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
  assert.equal(next.orchestration.invocations.length, 2)
  assert.equal(next.orchestration.project.baseline['main.mjs'], null)
  await assert.rejects(readFile(path.join(input.workspacePath, 'main.mjs')), { code: 'ENOENT' })
})

test('a failed automated gate cannot be bypassed by automatic text delivery', async (t) => {
  const { input, desktopProject, request } = await fixture(t, null, {
    localAgents: [member(() => reply('answer'))],
    checks: { delivery: () => false },
  })
  const { task } = await submit(desktopProject, { ...input, ...one })
  const failure = await waitFor(request, `${tasks}/${task.id}`, 'failed')
  assert.equal(failure.orchestration.failureReason, 'CHECK_FAILED:delivery')
})
