import { required } from '../required.mts'
import type { JobRecord } from '../contracts.mjs'
import { writeFile, readFile } from 'node:fs/promises'
import { archiveFixture } from '../archiveFixture.mts'
import { DatabaseSync } from 'node:sqlite'
import { unpackTask, packTask } from './taskStorage.mts'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, tasks, waitFor } from './fixture.mts'
import { singlePlan } from './engine.mts'
import { checkAcceptance } from './acceptance.mts'

const agent = {
  agentId: 'demo',
  providerId: 'local',
  modelId: 'demo',
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
}
async function setup(
  t: import('node:test').TestContext,
  checks = {},
  customPlan: unknown | undefined = undefined
) {
  const prompts: string[] = []
  const { input, request, restart } = await fixture(t, null, {
    checks,
    localAgents: [
      {
        ...agent,
        async run({ prompt }: { prompt: string }) {
          prompts.push(prompt)
          return { status: 'succeeded', summary: `三条公告${prompts.length}` }
        },
      },
    ],
  })
  const { task } = await request(
    tasks,
    {
      ...input,
      command: '只输出好',
      ...(customPlan ? { customPlan } : { mode: 'single', singleAgent: 'demo' }),
      approvalPolicy: { plan: 'auto' },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  return {
    input,
    prompts,
    request,
    restart,
    route,
    wait: (status: string) => waitFor(request, route, status),
  }
}
test('无目录单步文本使用独立空间，重试不重发，工程不可借用', async (t) => {
  const { request, input } = await fixture(t, null, {
    localAgents: [
      {
        ...agent,
        async run() {
          return { status: 'succeeded', summary: '内容' }
        },
      },
    ],
  })
  const start = {
    ...input,
    workspacePath: '',
    mode: 'single',
    singleAgent: 'demo',
    approvalPolicy: { plan: 'auto' },
  }
  const { task } = await request(tasks, start, 201)
  const again = await request(tasks, start, 201)
  assert.equal(again.task.id, task.id)
  const other = await request(tasks, { ...start, idempotencyKey: 'other' }, 201)
  assert.notEqual(other.task.workspacePath, task.workspacePath)
  await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
  await waitFor(request, `${tasks}/${other.task.id}`, 'awaiting_merge_approval')
  await request(tasks, { ...input, workspacePath: '' }, 400)
})

const decide = (task: JobRecord, decision = 'approve') => ({
  gate: 'merge',
  subjectHash: task.orchestration.subjectHash,
  expectedUpdatedAt: task.updatedAt,
  idempotencyKey: decision + task.updatedAt,
  decision,
})

test('非空只能进入人工核对，采用不会伪造自动验证', async (t) => {
  const { wait, request, route } = await setup(t)
  const first = await wait('awaiting_merge_approval'),
    s = first.orchestration
  assert.equal(s.acceptance[0].status, 'awaiting_human')
  assert.equal(s.evidence[0].kind, 'non_empty_check')
  assert.equal(s.evidence[0].status, 'received')
  const ctx = { subjectHash: s.subjectHash, acceptanceDefHash: s.evidence[0].acceptanceDefHash }
  assert.throws(
    () => checkAcceptance({ ...s, policy: { ...s.policy, requiredGates: ['missing'] } }, ctx),
    /GATE_PENDING/
  )
  assert.throws(
    () => checkAcceptance({ ...s, policy: { ...s.policy, approval: { merge: 'auto' } } }, ctx),
    /ACCEPTANCE_PENDING/
  )
  const { task } = await request(`${route}/approval`, decide(first))
  assert.equal(task.orchestration.status, 'completed')
  assert.deepEqual(task.orchestration.acceptance, s.acceptance)
  const search = await request('orchestration/search', { query: '三条公告' })
  assert.deepEqual(search.ids, [task.id])
  assert.deepEqual(search.matches, [{ id: task.id, source: '交付', snippet: '三条公告1' }])
})
test('只改最后一段保留上游产出并重新验证新版本', async (t) => {
  const plan = singlePlan('整理后撰写')
  plan.strategy = 'relay'
  plan.nodes.push({ ...plan.nodes[0], id: 'final', goal: '完成最终文本', dependsOn: ['respond'] })
  const { request, route, wait, prompts } = await setup(t, {}, plan)
  const first = await wait('awaiting_merge_approval'),
    s = first.orchestration
  const { task: v2 } = await request(`${route}/amend`, {
    note: '只改末段',
    scope: 'final',
    maxCalls: s.policy.budgets.maxCalls,
    expectedUpdatedAt: first.updatedAt,
    idempotencyKey: 'local',
  })
  assert.deepEqual(v2.orchestration.replans[0].kept, ['respond'])
  assert.equal(v2.orchestration.evidence[0].validity, 'superseded')
  await request(`${route}/approval`, {
    gate: 'plan',
    decision: 'approve',
    expectedUpdatedAt: v2.updatedAt,
    planVersion: 2,
    planHash: v2.orchestration.planHash,
    idempotencyKey: 'continue',
  })
  const revised = await wait('awaiting_merge_approval')
  assert.equal(prompts.length, 3)
  assert.match(prompts[2], /三条公告1/)
  assert.match(prompts[2], /previousDelivery.*三条公告2/)
  assert.equal(revised.orchestration.documents['result.md'], '三条公告3')
})
test('异常检查器不能退化成人工放行', async (t) => {
  const { wait } = await setup(t, {
    delivery() {
      throw Error('broken')
    },
  })
  assert.equal((await wait('failed')).orchestration.evidence[0].status, 'failed')
})
test('修改保留原稿、只生成一次新计划，结束不采纳可重启', async (t) => {
  const { wait, request, route, restart, prompts } = await setup(t)
  const first = await wait('awaiting_merge_approval'),
    s = first.orchestration
  const change = {
    expectedUpdatedAt: first.updatedAt,
    idempotencyKey: 'v2',
    note: '只改结尾',
    maxCalls: s.policy.budgets.maxCalls,
    subjectHash: s.subjectHash,
  }
  const { task: v2 } = await request(`${route}/amend`, change)
  await request(`${route}/amend`, change)
  assert.equal(v2.orchestration.approvals.at(-1).decision, 'request_changes')
  assert.equal(v2.orchestration.planVersion, 2)
  assert.equal(prompts.length, 1)
  await request(`${route}/approval`, decide(first), 409)
  await request(`${route}/approval`, {
    gate: 'plan',
    decision: 'approve',
    expectedUpdatedAt: v2.updatedAt,
    planVersion: 2,
    planHash: v2.orchestration.planHash,
    idempotencyKey: 'go',
  })
  const second = await wait('awaiting_merge_approval')
  assert.match(prompts[1], /previousDelivery.*三条公告1/)
  await request(`${route}/approval`, decide(second, 'reject'))
  await restart()
  assert.equal((await request(route)).task.orchestration.status, 'rejected')
  assert.equal((await request(tasks)).tasks[0].status, 'rejected')
})

test('查看超期账本及重启不会改写任务或结算记录', async (t) => {
  const { wait, request, route, restart } = await setup(t)
  const task = await wait('awaiting_merge_approval')
  const db = new DatabaseSync(path.join(task.workspacePath, 'orchestration.sqlite'))
  try {
    const read = () => required(db.prepare('SELECT body FROM core_tasks WHERE id=?').get(task.id), 'get').body
    const raw = unpackTask(db, String(read())),
      state = raw.orchestration
    const invocationId = state.invocations[0].id,
      resolveBy = '2000-01-01T00:00:00.000Z'
    state.reservations = [{ invocationId, status: 'pending_settlement', resolveBy }]
    db.exec('BEGIN IMMEDIATE')
    db.prepare('UPDATE core_tasks SET body=? WHERE id=?').run(packTask(db, raw), task.id)
    db.exec('COMMIT')
    db.prepare(
      "UPDATE core_ledger SET phase='pending_bill',snapshot=json_set(snapshot,'$.resolveBy',?) WHERE invocation_id=?"
    ).run(resolveBy, invocationId)
    const ledger = () => db.prepare('SELECT * FROM core_ledger WHERE invocation_id=?').get(invocationId)
    const before = read(),
      entry = ledger()
    await restart()
    assert.equal((await request(`${route}/ledger`)).ledger[0].phase, 'unresolved')
    assert.equal((await request(route)).task.orchestration.reservations[0].status, 'unresolved')
    assert.equal(read(), before)
    assert.deepEqual(ledger(), entry)
  } finally {
    db.close()
  }
})
test('概览扩展按授权汇总两代任务且不泄露内容', async (t) => {
  const { input, wait, request, restart } = await setup(t)
  await wait('awaiting_merge_approval')
  const call = (body: object) => request('extensions', { id: 'task-overview', ...body })
  await call({ op: 'enable' })
  await call({ op: 'grant', permission: 'tasks.count' })
  assert.deepEqual(await call({ op: 'run', action: 'summary' }), {
    total: 1,
    running: 0,
    waiting: 1,
    failed: 0,
  })
  const file = path.join(input.workspacePath, 'tasks.json')
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  const archived = archiveFixture(input.workspacePath)
  const original = JSON.stringify([archived])
  await writeFile(file, original)
  await restart()
  assert.equal((await request('tasks', { title: 'new' }, 409)).code, 'LEGACY_READ_ONLY')
  assert.equal((await request(`tasks/${archived.id}/run`, {}, 409)).code, 'LEGACY_READ_ONLY')
  assert.equal(await readFile(file, 'utf8'), original)
  assert.deepEqual(await call({ op: 'run', action: 'summary' }), {
    total: 2,
    running: 0,
    waiting: 2,
    failed: 0,
  })
})
