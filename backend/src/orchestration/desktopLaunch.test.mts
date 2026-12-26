import type { AgentRun } from '../contracts.mjs'
import type { SqlStore } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mjs'
import { firstPlanLauncher } from './desktopLaunch.mjs'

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
import { taskFixture } from './sparseFixture.mjs'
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
  await assert.rejects(
    submit(desktopProject, { ...input, ...spec, project: { ...spec.project, test: 'main.test.js' } }),
    { code: 'REVIEW_PLAN' }
  )
  assert.equal((await request(tasks)).tasks.length, 1)
})

test('smart text starts when planning finishes and releases the planning job first', async (t) => {
  const calls: unknown[] = []
  const { input, desktopProject, request } = await demo(t, (req: { kind: string }) => {
    calls.push(req.kind)
    return reply(req.kind === 'planner' ? JSON.stringify(plan) : '短文')
  })
  const { task } = await submit(desktopProject, { ...input, ...smart })
  const result = await waitFor(request, `${tasks}/${task.id}`, 'completed')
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
  let calls = 0
  const launch = firstPlanLauncher({
    route: () => {
      calls++
    },
    update: assert.fail,
    isClosed: () => false,
  })
  const state = (id: string, status: string, version: number, kind: string) =>
    launch(
      taskFixture({
        id,
        orchestration: { status, planVersion: version, launch: {}, events: [{ kind, actor: 'desktop' }] },
      })
    )
  state('replay', 'awaiting_approval', 1, 'result')
  state('new', 'planning', 0, 'create')
  state('new', 'awaiting_approval', 2, 'result')
  state('interrupted', 'planning', 0, 'create')
  state('interrupted', 'paused', 0, 'pause')
  state('interrupted', 'awaiting_approval', 1, 'result')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 0)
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
