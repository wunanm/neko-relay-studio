import { stepFixture, stateFixture } from './sparseFixture.mts'
import { required } from '../required.mts'
import type { AgentRun } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, tasks, waitFor } from './fixture.mts'
import { subtaskGrant } from './taskOperations.mts'

const ok = (summary: string) => ({ status: 'succeeded', summary, usage: { input: 51, output: 12 } })
const plan = {
  deliverable: 'text',
  strategy: 'single',
  taskType: 'docs',
  difficulty: 'low',
  why: '一句简单回应',
  acceptance: ['一句话'],
  steps: [{ goal: '写一句话', files: [] }],
}
type McpAccess = { url: string; token: string }
type MemberInput = AgentRun & {
  parentId?: string
  orchestrationMcp?: McpAccess
  effectivePermissions: { writeScopes: string[]; exec: string }
}
const member = (agentId: string, run: (req: MemberInput) => Promise<unknown>) => ({
  agentId,
  modelId: agentId,
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  run,
})
const grant = { members: ['reader', 'helper'], max: 2, parallel: 2 }
const ask = { requestId: 'record-1', agentId: 'reader', goal: '检查上文约束' }
const spawn = 'neko_spawn_subtask'
async function send(
  { url, token }: { url: string; token: unknown },
  method: string,
  params = {},
  extra = {}
) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!response.ok) return response.status
  const message = await response.json()
  if (message.error) return message.error.message
  return message.result.content ? JSON.parse(message.result.content[0].text) : message.result
}
const tool = (c: McpAccess, name: string, args: object) => send(c, 'tools/call', { name, arguments: args })
async function setup(
  t: import('node:test').TestContext,
  parent: (arg1: { url: string; token: string }, arg2: MemberInput) => unknown,
  child: (arg1: MemberInput) => unknown,
  maxCalls = 3
) {
  let problem: unknown, access: { url: string; token: string }
  const trace: unknown[][] = []
  const actors = ['parent', 'reader', 'helper'].map((agentId) =>
    member(agentId, async (req: MemberInput) => {
      trace.push([agentId, req.kind])
      try {
        if (req.kind === 'planner') {
          assert.equal(req.orchestrationMcp, undefined)
          return ok(JSON.stringify(plan))
        }
        if (agentId === 'parent') {
          access = required(req.orchestrationMcp, 'MCP')
          assert.ok(access)
          return await parent(access, req)
        }
        assert.equal(req.orchestrationMcp, undefined)
        assert.deepEqual(req.effectivePermissions.writeScopes, [])
        assert.equal(req.effectivePermissions.exec, 'none')
        return await child(req)
      } catch (error) {
        problem = error
        return { status: 'failed', reason: 'TEST_ERROR' }
      }
    })
  )
  const { request, input, restart } = await fixture(
    t,
    null,
    { localAgents: actors },
    { NEKO_SUBTASKS_ENABLED: '1' }
  )
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'smart',
      selection: { candidates: actors.map((a) => a.agentId), preferred: ['parent'] },
      planning: { subtasks: grant },
      budgets: { maxCalls },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const ready = await waitFor(request, route, 'awaiting_approval')
  assert.equal(ready.orchestration.assignments.respond, 'parent')
  assert.deepEqual(ready.orchestration.planning.subtasks, { ...grant, depth: 1 })
  await request(`${route}/approval`, {
    gate: 'plan',
    decision: 'approve',
    expectedUpdatedAt: ready.updatedAt,
    idempotencyKey: 'yes',
    planVersion: 1,
    planHash: ready.orchestration.planHash,
  })
  return {
    trace,
    request,
    route,
    restart,
    access: () => access,
    async wait(status: string) {
      const result = await waitFor(request, route, status).catch((cause) => {
        throw problem ?? cause
      })
      if (problem) throw problem
      return result.orchestration
    },
  }
}

test('临时代理只接受本次调用，派生与读取幂等，父任务结束后凭证失效', async (t) => {
  const { wait, restart, trace, request, route, access } = await setup(
    t,
    async (c: McpAccess) => {
      assert.match(c.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
      assert.equal(await send({ ...c, token: 'x' }, 'initialize'), 403)
      assert.equal(await send(c, 'initialize', {}, { Origin: 'http://localhost' }), 403)
      assert.equal((await send(c, 'tools/list')).tools.length, 4)
      for (const bad of [
        { taskId: 'any' },
        { agentId: 'parent' },
        { shell: 'ls' },
        { agentId: 'no' },
        { requestId: '../' },
      ])
        assert.equal(await tool(c, spawn, { ...ask, ...bad }), 'SUBTASK_DENIED')
      const [one, two] = await Promise.all([tool(c, spawn, ask), tool(c, spawn, ask)])
      assert.ok(one.callId)
      assert.equal(two.callId, one.callId)
      assert.equal(await tool(c, spawn, { ...ask, goal: '篡改' }), 'IDEMPOTENCY_KEY_REUSED')
      assert.equal((await tool(c, 'neko_wait_task', { requestId: ask.requestId })).text, '结论')
      const diff = await tool(c, 'neko_read_diff', { requestId: ask.requestId })
      assert.equal(diff.proposal, '结论')
      assert.deepEqual(diff.files, [])
      assert.equal((await tool(c, spawn, ask)).text, '结论')
      return ok('完成')
    },
    async () => {
      await delay(75)
      return ok('结论')
    }
  )
  const s = await wait('awaiting_merge_approval')
  assert.equal(s.operations.length, 1)
  assert.ok(!JSON.stringify(s).includes(access().token))
  await assert.rejects(send(access(), 'tools/list'))
  await restart()
  const ledger = (await request(`${route}/ledger`)).ledger
  assert.equal(ledger.length, 3)
  assert.equal(ledger[2].kind, 'subtask')
  assert.equal(ledger[2].parentId, ledger[1].invocationId)
  assert.equal(ledger[2].operationId, ask.requestId)
  assert.equal(trace.length, 3)
})

test('两名子任务争用最后一次调用，账本只派出一次', async (t) => {
  const { wait, trace } = await setup(
    t,
    async (c: McpAccess) => {
      const pair = await Promise.all([
        tool(c, spawn, ask),
        tool(c, spawn, { ...ask, requestId: 'two', agentId: 'helper' }),
      ])
      assert.equal(pair.filter((x) => x.callId).length, 1)
      assert.ok(pair.includes('BUDGET_EXCEEDED'))
      return ok('完成')
    },
    async () => {
      await delay(100)
      return ok('建议')
    }
  )
  const s = await wait('awaiting_merge_approval')
  assert.equal(trace.length, 3)
  assert.equal(s.invocations.length, 3)
  assert.equal(s.operations.length, 1)
  assert.equal(s.operations[0].status, 'succeeded')
})

test('单独取消与重复等待，父任务正常收尾', async (t) => {
  const { wait, trace } = await setup(
    t,
    async (c: McpAccess) => {
      await tool(c, spawn, ask)
      for (const name of ['neko_cancel_subtask', 'neko_wait_task', 'neko_cancel_subtask'])
        assert.equal((await tool(c, name, { requestId: ask.requestId })).status, 'cancelled')
      return ok('完成')
    },
    async (req: AgentRun) =>
      new Promise((resolve) =>
        req.signal.addEventListener('abort', () => resolve({ status: 'failed', reason: 'EXECUTION_ABORTED' }))
      )
  )
  const s = await wait('awaiting_merge_approval')
  assert.ok(s.executionLeases.every((l: { status: string }) => l.status === 'released'))
  assert.equal(trace.length, 3)
})

test('父任务取消传播到子任务，回执丢失时保留执行名额直至核实', async (t) => {
  const { wait, trace, request, route, restart } = await setup(
    t,
    async (c: McpAccess, req: AgentRun) => {
      await tool(c, spawn, ask)
      if (!req.signal.aborted) await new Promise((resolve) => req.signal.addEventListener('abort', resolve))
      return { status: 'failed', reason: 'EXECUTION_ABORTED' }
    },
    async (req: AgentRun) =>
      new Promise((resolve) => req.signal.addEventListener('abort', () => resolve({ status: 'unknown' })))
  )
  for (let i = 0; i < 80 && trace.length < 3; i++) await delay(20)
  const { task } = await request(route)
  assert.equal(trace.length, 3)
  await request(`${route}/cancel`, { expectedUpdatedAt: task.updatedAt, idempotencyKey: 'stop' })
  await wait('cancelling')
  for (let i = 0; i < 80 && (await request(route)).task.orchestration.operations[0].status === 'running'; i++)
    await delay(20)
  await restart()
  const s = await wait('cancelling')
  assert.equal(s.operations[0].status, 'unknown')
  assert.deepEqual(s.cancellation.unresolvedInvocationIds, [s.operations[0].id])
  assert.equal(s.executionLeases.at(-1).status, 'held')
  assert.equal(trace.length, 3)
})
test('子任务默认关闭，拒绝越权、超额与同席不同档', () => {
  const env = { NEKO_SUBTASKS_ENABLED: '1' }
  assert.throws(() => subtaskGrant(grant, grant.members, {}))
  const members = ['neko:gemini-helium-high', 'neko:gemini-helium-medium']
  assert.throws(() => subtaskGrant({ ...grant, members }, members, env))
  for (const extra of [{ max: 0 }, { parallel: 4 }, { members: ['bad'] }])
    assert.throws(() => subtaskGrant({ ...grant, ...extra }, grant.members, env))
})

import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { childWorkspace, draftFiles } from './childDraft.mts'
import { sha256 } from './workspace/manifest.mts'

test('子任务文件只取已审批的源文件，拒绝测试、引用、越界和无效提案', async () => {
  const files = [
    'x.mjs',
    'dep.test.js',
    'spec/b.mjs',
    'tests/app.js',
    'excluded/a.mjs',
    'package.json',
    '../y.js',
    'credentials.js',
    'large.ts',
    'new.js',
    'other.js',
  ]
  const node = stepFixture({ writeScope: files.slice(0, -1) })
  const source = Object.fromEntries(files.map((f) => [f, 'let x=1']))
  source['large.ts'] = 'x'.repeat(6145)
  delete source['new.js']
  const baseline = Object.fromEntries(Object.entries(source).map(([f, v]) => [f, sha256(v)]))
  const s = stateFixture({
    planning: {
      engineering: true,
      discovery: { excluded: ['excluded'] },
      subtasks: {} as { fileDrafts?: boolean },
    },
    policy: {} as { automation?: { autoDeliver: boolean } },
    project: { files, source, baseline },
  })
  assert.deepEqual(draftFiles(s, node), [])
  s.planning.subtasks.fileDrafts = true
  assert.deepEqual(draftFiles(s, node), ['x.mjs'])
  const work = childWorkspace(s, node, 'x.mjs', '修改变量')
  for (const summary of [
    'hello',
    '{}',
    '{"content":"let = ;"}',
    '{"content":"let x=1"}',
    '{"path":"x.mjs","content":"let x=2"}',
  ])
    assert.equal((await required(work, 'work').validate(ok(summary))).status, 'failed')
  const draft = await required(work, 'work').validate(ok('{"content":"let x=2"}'))
  assert('fileDraft' in draft)
  assert.equal(draft.fileDraft.content, 'let x=2')
  assert.equal(source['x.mjs'], 'let x=1')
  s.policy.automation = { autoDeliver: true, maxReworks: 0 }
  assert.deepEqual(draftFiles(s, node), [])
})

test('并行子任务文件提案经父步骤采纳、独立审查、真实函数测试和授权后写回', async (t) => {
  const file = 'math.mjs',
    before = 'export function percent(n){return n}',
    content = 'export function percent(n){return Math.round(n*100)}\n'
  const advice = { ...ask, file }
  const trace = []
  let problem: unknown | undefined
  const people = ['parent', 'reader', 'reviewer'].map((agentId, i) =>
    member(agentId, async (req: MemberInput) => {
      trace.push([agentId, req.kind])
      try {
        if (req.kind === 'planner')
          return ok(
            JSON.stringify({
              strategy: 'team',
              deliverable: 'project',
              taskType: 'bug_fix',
              difficulty: 'low',
              why: '独立审查计算',
              acceptance: ['输出百分数'],
              steps: [
                { slot: 1, goal: '修改计算', duty: 'backend', files: [file], after: [] },
                { slot: 2, goal: '展示结果', duty: 'frontend', files: ['display.mjs'], after: [1] },
                { slot: 3, goal: '核查约束', duty: 'reviewer', files: [], after: [1, 2] },
              ],
              cases: [
                {
                  criterion: 1,
                  title: '百分比',
                  kind: 'call',
                  file,
                  input: '["percent",0.5]',
                  expected: '50',
                },
              ],
            })
          )
        if (req.kind === 'review') {
          assert.equal(req.orchestrationMcp, undefined)
          return ok('PASS')
        }
        if (i === 1 && !req.parentId)
          return ok(
            JSON.stringify({
              tool: 'write',
              path: 'display.mjs',
              done: true,
              content: "export {percent} from './math.mjs'",
            })
          )
        if (i === 1) {
          assert.equal(req.orchestrationMcp, undefined)
          assert.ok(required(req.prompt, 'req.prompt').includes(before))
          assert.deepEqual(req.effectivePermissions.writeScopes, [])
          assert.equal(req.effectivePermissions.exec, 'none')
          return ok(JSON.stringify({ content }))
        }
        const c = required(req.orchestrationMcp, 'MCP')
        assert.deepEqual((await send(c, 'tools/list')).tools[0].inputSchema.properties.file.enum, [file])
        assert.equal(await tool(c, spawn, { ...advice, file: '../x.mjs' }), 'SUBTASK_FILE_DENIED')
        const launched = await tool(c, spawn, advice)
        assert.ok(launched.callId, JSON.stringify(launched))
        assert.equal((await tool(c, spawn, advice)).callId, launched.callId)
        const query = { requestId: advice.requestId }
        assert.equal((await tool(c, 'neko_wait_task', query)).status, 'succeeded')
        const diff = await tool(c, 'neko_read_diff', query)
        assert.equal(diff.files.length, 1)
        const [draft] = diff.files
        assert.equal(draft.before, before)
        assert.equal(draft.content, content)
        return ok(JSON.stringify({ tool: 'write', path: file, done: true, content: draft.content }))
      } catch (e) {
        problem = e
        return { status: 'failed', reason: 'TEST_ERROR' }
      }
    })
  )
  const { request, input, restart } = await fixture(
    t,
    null,
    { localAgents: people },
    { NEKO_SUBTASKS_ENABLED: '1' }
  )
  const root = path.join(input.workspacePath, 'workspace')
  await mkdir(root)
  await writeFile(path.join(root, file), before)
  const body = {
    ...input,
    workspacePath: root,
    mode: 'smart',
    command: '修改计算',
    planning: {
      engineering: true,
      files: [file, 'display.mjs'],
      proposeFiles: true,
      generateTests: true,
      subtasks: { members: ['reader'], max: 1, parallel: 1, fileDrafts: true },
    },
    team: {
      mode: 'fixed',
      size: 3,
      parallelism: 1,
      roles: { parent: 'backend', reader: 'frontend', reviewer: 'reviewer' },
    },
    automation: { maxReworks: 1, autoDeliver: false },
    selection: { candidates: people.map((a) => a.agentId), preferred: ['parent'] },
  }
  assert.equal(
    (
      await request(
        tasks,
        { ...body, idempotencyKey: 'auto', automation: { maxReworks: 1, autoDeliver: true } },
        400
      )
    ).code,
    'INVALID_SUBTASK_GRANT'
  )
  const { task } = await request(tasks, body, 201)
  const route = `${tasks}/${task.id}`
  try {
    const plan = await waitFor(request, route, 'awaiting_approval')
    await request(`${route}/approval`, {
      gate: 'plan',
      decision: 'approve',
      expectedUpdatedAt: plan.updatedAt,
      planVersion: 1,
      planHash: plan.orchestration.planHash,
      idempotencyKey: 'yes',
    })
    const done = await waitFor(request, route, 'awaiting_merge_approval', 20000)
    assert.equal(done.orchestration.testResult.tests, 1)
    assert.equal(done.orchestration.reviews[0].passed, true)
    assert.equal(await readFile(path.join(root, file), 'utf8'), before)
    await restart()
    const ready = await waitFor(request, route, 'awaiting_merge_approval')
    assert.equal(ready.orchestration.operations[0].fileDraft.digest, sha256(content))
    assert.equal(ready.orchestration.documents[file], content)
    assert.equal((await request(`${route}/ledger`)).ledger.length, 5)
    await request(`${route}/approval`, {
      gate: 'merge',
      decision: 'approve',
      expectedUpdatedAt: ready.updatedAt,
      subjectHash: ready.orchestration.subjectHash,
      idempotencyKey: 'merge',
    })
    assert.equal(await readFile(path.join(root, file), 'utf8'), content)
    assert.equal(trace.length, 5)
  } catch (cause) {
    throw problem ?? cause
  }
  if (problem) throw problem
})
