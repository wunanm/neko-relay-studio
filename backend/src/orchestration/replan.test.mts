import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import type { JobRecord, StepSpec } from '../contracts.mjs'
import { required } from '../required.mts'
import { fixture, tasks, waitFor } from './fixture.mts'

const ok = (summary: string) => ({ status: 'succeeded', summary })
const file = (name: string, value: string) => ok(`<<<FILE: ${name}>>>\n${value}\n<<<END_FILE>>>`)
const actor = (agentId: string, run: unknown) => ({
  agentId,
  run,
  modelId: agentId,
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
})
const single = { strategy: 'single', files: ['a.txt'], members: ['a'] }

async function start(
  t: import('node:test').TestContext,
  localAgents: unknown,
  extra: object,
  before?: (arg1: (file: string, value: string) => Promise<void>) => unknown
) {
  const { request, input, restart } = await fixture(t, null, { localAgents })
  const put = (file: string, value: string) => writeFile(path.join(input.workspacePath, file), value)
  if (before) await before(put)
  const { task } = await request(tasks, { ...input, ...extra }, 201)
  const route = `${tasks}/${task.id}`
  const wait = (status: string) => waitFor(request, route, status)
  const act = (cur: { updatedAt: string }, name: string, body = {}, status?: number) =>
    request(
      `${route}/${name}`,
      {
        idempotencyKey: name + cur.updatedAt,
        expectedUpdatedAt: cur.updatedAt,
        ...body,
      },
      status
    )
  const approve = (cur: JobRecord, status?: number) =>
    act(
      cur,
      'approval',
      {
        decision: 'approve',
        gate: 'plan',
        planVersion: cur.orchestration.planVersion,
        planHash: cur.orchestration.planHash,
      },
      status
    )
  const merge = (cur: JobRecord, status?: number) =>
    act(
      cur,
      'approval',
      { decision: 'approve', gate: 'merge', subjectHash: cur.orchestration.subjectHash },
      status
    )
  await approve(await wait('awaiting_approval'))
  return { put, act, wait, approve, merge, restart }
}

test('并行成果按文件保留，冲突修订可重放、重启，审批绑定新基线，旧验收失效', async (t) => {
  const calls: string[] = []
  const { put, wait, act, approve, restart, merge } = await start(
    t,
    [
      actor('a', ({ prompt }: { prompt: string }) => {
        calls.push(prompt)
        return file('a.txt', calls.length === 1 ? '原候选' : '保留手改并补全')
      }),
      actor('b', () => file('b.txt', '不重做')),
    ],
    { project: { ...single, strategy: 'parallel_split', secondFiles: ['b.txt'], members: ['a', 'b'] } }
  )
  const first = await wait('awaiting_merge_approval')
  await put('a.txt', '用户手改')
  assert.equal((await merge(first, 409)).code, 'WRITEBACK_REVIEW_REQUIRED')
  const changed = await wait('awaiting_merge_approval')
  assert.deepEqual(changed.replan.kept, ['right'])
  const { task: proposal } = await act(changed, 'replan')
  assert.deepEqual((await act(changed, 'replan')).task, proposal)
  assert.equal(proposal.orchestration.status, 'awaiting_approval')
  assert.notEqual(proposal.orchestration.planHash, first.orchestration.planHash)
  assert.equal(proposal.orchestration.replans[0].previous['a.txt'].trim(), '原候选')
  assert.equal(proposal.orchestration.evidence[0].validity, 'superseded')
  await restart()
  await approve(await wait('awaiting_approval'))
  const next = await wait('awaiting_merge_approval')
  assert.match(calls[1], /用户手改/)
  assert.doesNotMatch(calls[1], /原候选/)
  assert.equal(next.orchestration.invocations.length, 3)
  assert.equal(next.orchestration.evidence.at(-1).planVersion, 2)
  const { task: done } = await merge(next)
  assert.equal((await readFile(path.join(done.workspacePath, 'a.txt'), 'utf8')).trim(), '保留手改并补全')
  assert.equal((await readFile(path.join(done.workspacePath, 'b.txt'), 'utf8')).trim(), '不重做')
  await act(done, 'replan', {}, 409)
})

test('二次变化拒绝过期审批，参考文件影响整条接力，最多两次重排', async (t) => {
  const { put, wait, act, approve } = await start(
    t,
    [actor('a', () => file('a.txt', '初稿')), actor('b', () => file('a.txt', '定稿'))],
    { project: { ...single, strategy: 'relay', members: ['a', 'b'], references: ['spec.txt'] } },
    (put: (arg1: string, arg2: string) => Promise<void>) => put('spec.txt', '旧')
  )
  const task = await wait('awaiting_merge_approval')
  await put('spec.txt', '新')
  const { task: v2 } = await act(task, 'replan')
  assert.deepEqual(v2.orchestration.replans[0].rerun, ['respond', 'finish'])
  await put('spec.txt', '再次变化')
  assert.equal((await approve(v2, 409)).code, 'WORKSPACE_CHANGED')
  const { task: v3 } = await act(v2, 'replan')
  await put('spec.txt', '最终版')
  assert.equal((await act(v3, 'replan', {}, 409)).code, 'REPLAN_LIMIT')
  assert.equal(v3.orchestration.invocations.length, 2)
})

test('只读测试变化不阻止交付，按需零模型补跑，保留最后写入检查', async (t) => {
  let change: () => Promise<void>
  const script = "import test from 'node:test'; test('ok',()=>{});"
  const { wait, put, act, approve, merge } = await start(
    t,
    [
      actor('a', async () => {
        await change()
        return file('a.txt', '候选')
      }),
    ],
    {
      project: { ...single, test: 'check.test.mjs' },
      budgets: { maxCalls: 1 },
      automation: { maxReworks: 1, autoDeliver: false },
    },
    (put: (arg1: string, arg2: string) => Promise<void>) => {
      change = () => put('check.test.mjs', `${script}\n`)
      return put('check.test.mjs', script)
    }
  )
  const first = await wait('awaiting_merge_approval')
  assert.equal(first.replan, undefined)
  const { task: revision } = await act(first, 'replan')
  assert.equal(revision.orchestration.policy.automation.autoDeliver, false)
  await approve(revision)
  const next = await wait('awaiting_merge_approval')
  assert.equal(next.orchestration.invocations.length, 1)
  assert.equal(next.orchestration.testResult.status, 'passed')
  await put('a.txt', '保留')
  assert.equal((await merge(next, 409)).code, 'WRITEBACK_REVIEW_REQUIRED')
  assert.equal((await act(next, 'replan', {}, 409)).code, 'BUDGET_EXCEEDED')
  assert.equal(await readFile(path.join(next.workspacePath, 'a.txt'), 'utf8'), '保留')
})

test('智能重排为不可用的审查者换人，保留作者，不放宽候选或静默执行', async (t) => {
  const plan = {
    deliverable: 'text',
    strategy: 'review_loop',
    taskType: 'docs',
    difficulty: 'low',
    why: '需核实',
    acceptance: ['准确'],
    steps: [
      { goal: '撰写', files: [] },
      { goal: '核实', files: [] },
    ],
  }
  const ids = ['a', 'b', 'c']
  const { wait, act, approve } = await start(
    t,
    [
      actor('a', (req: { kind: string }) => (req.kind === 'planner' ? ok(JSON.stringify(plan)) : ok('成稿'))),
      actor('b', () => ({ status: 'not_started', reason: 'CODEX_NOT_READY' })),
      actor('c', () => ok('PASS')),
      actor('outside', () => assert.fail('未经授权')),
    ],
    { mode: 'smart', selection: { preferred: ids, candidates: ids }, budgets: { maxCalls: 5 } }
  )
  const first = await wait('blocked')
  const { task: proposal } = await act(first, 'replan')
  assert.equal(proposal.orchestration.invocations.length, 3)
  assert.deepEqual(proposal.orchestration.assignments, { respond: 'a', review: 'c' })
  await approve(proposal)
  const next = await wait('awaiting_merge_approval')
  assert.deepEqual(
    next.orchestration.invocations.map((i: { agentId: string }) => i.agentId),
    ['a', 'a', 'b', 'c']
  )
  assert.equal(next.orchestration.reviews[0].agentId, 'c')
})

test('返工耗尽后由其他候选接续失败稿和验收反馈，任务预算与返工计数不重置', async (t) => {
  const plan = {
    deliverable: 'project',
    strategy: 'single',
    taskType: 'feature_development',
    difficulty: 'low',
    why: '只需写标题',
    acceptance: ['标题显示完成数'],
    steps: [{ goal: '写标题', files: ['a.txt'] }],
  }
  const script = `import test from 'node:test'; import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    test('a.txt 完成数',()=>assert.equal(readFileSync('a.txt','utf8').trim(),'完成 3 项'));`
  let prompt: string | undefined
  const { wait, act, approve } = await start(
    t,
    [
      actor('a', (r: { kind: string }) =>
        r.kind === 'planner' ? ok(JSON.stringify(plan)) : file('a.txt', '未标数量')
      ),
      actor('b', (r: { prompt: string }) => {
        prompt = r.prompt
        return file('a.txt', '完成 3 项')
      }),
    ],
    {
      mode: 'smart',
      selection: { candidates: ['a', 'b'], preferred: ['a'] },
      budgets: { maxCalls: 4 },
      planning: { files: ['a.txt'], test: 'check.test.mjs' },
      automation: { maxReworks: 1, autoDeliver: true },
    },
    (put: (arg1: string, arg2: string) => Promise<void>) => put('check.test.mjs', script)
  )
  const failed = await wait('needs_revision')
  assert.equal(failed.orchestration.failureReason, 'REWORK_LIMIT')
  const { task: v2 } = await act(failed, 'replan')
  await approve(v2)
  const next = await wait('awaiting_merge_approval')
  assert.match(required(prompt, 'prompt'), /未标数量/)
  assert.match(required(prompt, 'prompt'), /完成 3 项/)
  assert.doesNotMatch(required(prompt, 'prompt'), /node:assert/)
  assert.equal(next.orchestration.repairs.length, 1)
  assert.equal(next.orchestration.invocations.length, 4)
  assert.equal(next.orchestration.testResult.status, 'passed')
})

test('跨文件连续失败先统一接口，再按两条依赖执行，验收只归因到相关文件', async (t) => {
  const plan = {
    deliverable: 'project',
    strategy: 'parallel_split',
    taskType: 'feature_development',
    difficulty: 'medium',
    why: '拆开写',
    acceptance: ['接口一致'],
    steps: [
      { goal: '定义接口', files: ['a.txt'] },
      { goal: '使用接口', files: ['b.txt'] },
    ],
  }
  const script = `import test from 'node:test'; import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    test('a.txt 与 b.txt 保持一致',()=>assert.equal(readFileSync('a.txt','utf8'),readFileSync('b.txt','utf8')));`
  const agent = ({ kind, nodeId, prompt }: { kind: string; nodeId: string; prompt: string }) => {
    if (kind === 'planner') return ok(JSON.stringify(plan))
    if (nodeId === 'contract') return ok('统一使用 title 字段')
    const left = nodeId === 'left'
    return file(
      left ? 'a.txt' : 'b.txt',
      prompt.includes('统一使用 title 字段') ? 'title' : left ? 'key' : 'name'
    )
  }
  const { wait, act, approve } = await start(
    t,
    [actor('a', agent), actor('b', agent)],
    {
      mode: 'smart',
      selection: { candidates: ['a', 'b'] },
      budgets: { maxCalls: 8 },
      planning: { files: ['a.txt', 'b.txt'], test: 'check.test.mjs' },
      automation: { maxReworks: 1, autoDeliver: true },
    },
    (put: (arg1: string, arg2: string) => Promise<void>) => put('check.test.mjs', script)
  )
  const failed = await wait('needs_revision')
  assert.equal(failed.replan.strategy, 'hybrid')
  const { task: v2 } = await act(failed, 'replan')
  assert.equal(v2.orchestration.plan.strategy, 'hybrid')
  assert.deepEqual(
    v2.orchestration.plan.nodes.map((n: StepSpec) => n.dependsOn),
    [[], ['contract'], ['contract']]
  )
  await approve(v2)
  const { orchestration: s } = await wait('awaiting_merge_approval')
  assert.deepEqual(
    s.invocations.slice(-3).map((c: { nodeId: string }) => c.nodeId),
    ['contract', 'left', 'right']
  )
  assert.ok(
    s.attempts[1].observations.some(
      (o: { file: string; status: string }) => o.file === 'a.txt' && o.status === 'failed'
    )
  )
  assert.ok(!s.attempts[1].observations.some((o: { file: string }) => o.file === 'b.txt'))
  assert.equal(s.testResult.status, 'passed')
  assert.equal(s.invocations.length, 8)
})
