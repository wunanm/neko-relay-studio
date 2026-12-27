import { required } from '../required.mts'
import type { JobRecord, AgentRun } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mts'

const ok = (summary: string) => ({ status: 'succeeded', summary, usage: { input: 41, output: 8 } })
const actor = (agentId: string, run: unknown, extra = {}) => ({
  agentId,
  modelId: agentId,
  health: { status: 'available' } as { status: string; reason?: string },
  capabilities: { tags: ['text'] },
  run,
  ...extra,
})
const step = (goal: string, ...files: unknown[]) => ({ goal, files })
const simple = {
  deliverable: 'text',
  strategy: 'single',
  taskType: 'docs',
  difficulty: 'low',
  why: '短文只需一人撰写',
  acceptance: ['一句话'],
  steps: [step('撰写一句引导语')],
}
const file = (name: string, content: string) => ok(`<<<FILE: ${name}>>>\n${content}\n<<<END_FILE>>>`)

async function start(
  t: import('node:test').TestContext,
  localAgents: unknown,
  extra = {},
  setup?: ((root: string) => unknown) | null,
  browser?: unknown,
  resources?: Parameters<typeof fixture>[1]
) {
  const { request, input, restart } = await fixture(t, resources, { localAgents, browser })
  if (setup) await setup(input.workspacePath)
  const body = { ...input, mode: 'smart', ...extra }
  const { task } = await request(tasks, body, 201)
  const route = `${tasks}/${task.id}`
  const approve = (current: JobRecord) =>
    request(`${route}/approval`, {
      gate: 'plan',
      decision: 'approve',
      expectedUpdatedAt: current.updatedAt,
      idempotencyKey: 'plan',
      planVersion: 1,
      planHash: current.orchestration.planHash,
    })
  return {
    request,
    route,
    restart,
    approve,
    wait: (status: string) => waitFor(request, route, status),
    replay: () => request(tasks, body, 201),
  }
}

test('简单任务只规划一次，审批前不执行，重启后保留选人依据和账本', async (t) => {
  const calls: unknown[] = []
  const { replay, request, route, restart, approve, wait } = await start(
    t,
    [
      actor('writer', (req: { kind: string }) => {
        calls.push(req.kind)
        return req.kind === 'planner' ? ok(JSON.stringify(simple)) : ok('准备好就开始吧。')
      }),
      actor('excluded', () => assert.fail('不允许派单'), { structuredPlan: true }),
    ],
    { selection: { candidates: ['writer'] }, budgets: { maxCalls: 2 } }
  )
  const ready = await wait('awaiting_approval')
  await replay()
  await restart()
  const plan = ready.orchestration
  assert.deepEqual(calls, ['planner'])
  assert.equal(plan.assignments.respond, 'writer')
  assert.equal(plan.plan.nodes[0].selection, undefined)
  assert.equal(plan.decisions[0].nodeId, 'planning')
  assert.equal((await request(tasks)).tasks[0].author, 'writer')
  await approve(ready)
  const done = await wait('awaiting_merge_approval')
  assert.equal(done.orchestration.documents['result.md'], '准备好就开始吧。')
  assert.deepEqual(calls, ['planner', 'execution'])
  assert.equal((await request(`${route}/ledger`)).ledger.length, 2)
})

test('根据角色和额度联合选人，独立审查不能由作者代替', async (t) => {
  const draft = { ...simple, strategy: 'review_loop', steps: [step('写稿'), step('核实约束')] }
  const { wait, approve } = await start(
    t,
    [
      actor(
        'only-reviewer',
        (req: { kind: string }) => (req.kind === 'planner' ? ok(JSON.stringify(draft)) : ok('PASS')),
        {
          structuredPlan: true,
        }
      ),
      actor('writer', () => ok('一篇稿子。'), {
        capabilities: { tags: ['text'], roles: ['researcher', 'developer'] },
      }),
      actor('empty', () => assert.fail('零额度'), { health: { status: 'available', remaining: 0 } }),
    ],
    { selection: { preferred: ['empty', 'only-reviewer'] } }
  )
  const ready = await wait('awaiting_approval')
  assert.deepEqual(ready.orchestration.assignments, { respond: 'writer', review: 'only-reviewer' })
  await approve(ready)
  assert.equal((await wait('awaiting_merge_approval')).orchestration.reviews[0].passed, true)
})

test('模型不能指定成员或扩权，非法规划仅允许修复一次并单独记账', async (t) => {
  let calls = 0
  const { wait, request, route } = await start(
    t,
    [
      actor('model', () => {
        calls++
        return ok(
          JSON.stringify(
            calls === 1
              ? { ...simple, agentId: 'admin' }
              : { ...simple, deliverable: 'project', steps: [step('超出授权', 'other.js')] }
          )
        )
      }),
    ],
    { planning: { files: ['main.js'] } }
  )
  const { orchestration: state } = await wait('blocked')
  assert.equal(state.blockedReason, 'WRITE_OUT_OF_SCOPE')
  assert.equal(calls, 2)
  assert.deepEqual(
    state.invocations.map((i: { kind: string }) => i.kind),
    ['planner', 'plan_repair']
  )
  assert.equal((await request(`${route}/ledger`)).ledger.length, 2)
  assert.equal(state.documents, undefined)
})

test('项目计划修复后先定接口再分工，规划阶段只传文件名，确认后才读取内容', async (t) => {
  const draft = {
    ...simple,
    deliverable: 'project',
    strategy: 'hybrid',
    taskType: 'feature_development',
    steps: [step('约定接口'), step('实现服务', 'service.txt'), step('实现视图', 'view.txt')],
  }
  function run(req: AgentRun) {
    if (req.kind === 'planner') return ok('oops')
    if (req.kind === 'plan_repair') {
      assert.doesNotMatch(req.prompt, /source-before-approval/)
      return ok(JSON.stringify(draft))
    }
    if (req.nodeId === 'contract') return ok('shape-42')
    assert.match(req.prompt, /source-before-approval/)
    assert.match(req.prompt, /shape-42/)
    return req.nodeId === 'left' ? file('service.txt', 'A') : file('view.txt', 'B')
  }
  const { approve, wait } = await start(
    t,
    [actor('a', run), actor('b', run)],
    { planning: { files: ['service.txt', 'view.txt'] } },
    (root: string) => writeFile(path.join(root, 'view.txt'), 'source-before-approval')
  )
  const ready = await wait('awaiting_approval')
  assert.equal(ready.orchestration.project.source, undefined)
  assert.notEqual(ready.orchestration.assignments.left, ready.orchestration.assignments.right)
  await approve(ready)
  const { orchestration: state } = await wait('awaiting_merge_approval')
  assert.deepEqual(state.documents, { 'service.txt': 'A\n', 'view.txt': 'B\n' })
  assert.equal(state.invocations.length, 5)
})

test('无规划者、预算不足和外部结果未知都不启动后续模型', async (t) => {
  const ready = actor('model', () => ({ status: 'unknown' }))
  for (const [agents, maxCalls, code, calls] of [
    [[], 3, 'NO_PLANNER', 0],
    [[ready], 1, 'BUDGET_EXCEEDED', 0],
    [[ready], 3, 'EXTERNAL_OUTCOME_UNKNOWN', 1],
  ]) {
    const { wait } = await start(t, agents, { budgets: { maxCalls } })
    const { orchestration: state } = await wait('blocked')
    assert.equal(state.blockedReason, code)
    assert.equal(state.invocations.length, calls)
  }
})

test('智能编排一次授权后通过真实失败测试定位责任文件，修复、复测并自动写入', async (t) => {
  const draft = {
    ...simple,
    deliverable: 'project',
    strategy: 'parallel_split',
    taskType: 'feature_development',
    acceptance: ['进度按 done 为真计数'],
    steps: [step('实现进度', 'progress.mjs'), step('写标题', 'title.txt')],
  }
  const run = ({
    kind,
    nodeId,
    prompt,
    repairRound,
  }: {
    kind: string
    nodeId: string
    prompt: string
    repairRound: unknown
  }) => {
    if (kind === 'planner') return ok(JSON.stringify(draft))
    assert.doesNotMatch(prompt, /PRIVATE_TEST_SOURCE|PRIVATE_CONSOLE|node:assert/)
    if (nodeId === 'right') return file('title.txt', '进度')
    if (repairRound) {
      assert.match(prompt, /progress.mjs 仅统计已完成 · 预期 1，实际 2/)
      assert.match(prompt, /tasks.length/)
      assert.match(prompt, /进度按 done 为真计数/)
    }
    return file(
      'progress.mjs',
      repairRound
        ? 'export default tasks => tasks.filter(t => t.done === true).length;'
        : 'export default tasks => tasks.length;'
    )
  }
  const { wait, approve, request, route } = await start(
    t,
    [actor('one', run), actor('two', run)],
    {
      planning: { files: ['progress.mjs', 'title.txt'], test: 'check.test.mjs' },
      automation: { maxReworks: 2, autoDeliver: true },
    },
    (root: string) =>
      writeFile(
        path.join(root, 'check.test.mjs'),
        `
    import test from 'node:test'; import assert from 'node:assert/strict';
    import count from './progress.mjs';
    // PRIVATE_TEST_SOURCE
    test('progress.mjs 仅统计已完成', () => {
      console.log('PRIVATE_CONSOLE');
      assert.equal(count([{done:true}, {done:false}]), 1);
    });`
      )
  )
  const plan = await wait('awaiting_approval')
  await approve(plan)
  const done = await wait('completed')
  const s = done.orchestration
  assert.deepEqual(
    s.approvals.map((a: { approvedBy: unknown }) => a.approvedBy),
    ['local-user', 'engine']
  )
  assert.deepEqual(
    s.invocations.map((c: { nodeId: string }) => c.nodeId),
    ['planning', 'left', 'right', 'left']
  )
  assert.equal(s.invocations[1].agentId, s.invocations[3].agentId)
  assert.deepEqual(s.repairs[0].nodeIds, ['left'])
  const evidence = s.evidence.filter((e: { gateId: string }) => e.gateId === 'node_test')
  assert.deepEqual(
    evidence.map((e: { status: string; validity: unknown }) => [e.status, e.validity]),
    [
      ['failed', 'superseded'],
      ['passed', 'valid'],
    ]
  )
  assert.notEqual(evidence[0].subject.treeHash, s.subjectHash)
  assert.equal(evidence[1].subject.treeHash, s.subjectHash)
  assert.equal((await request(`${route}/ledger`)).ledger.length, 4)
  for (const name of s.project.files)
    assert.equal(await readFile(path.join(done.workspacePath, name), 'utf8'), s.documents[name])
})

const generate = {
  planning: { proposeFiles: true, generateTests: true },
  automation: { maxReworks: 2, autoDeliver: true },
}
const projectDraft = {
  ...simple,
  deliverable: 'project',
  taskType: 'feature_development',
  why: '单模块统计',
  steps: [step('导出 count 函数', 'progress.mjs')],
  acceptance: ['仅统计已完成项', '空列表返回零', '非数组抛出类型错误'],
  cases: [
    {
      criterion: 1,
      title: '混合清单',
      kind: 'call',
      file: 'progress.mjs',
      input: '["count",[true,false]]',
      expected: '1',
    },
    {
      criterion: 2,
      title: '空列表',
      kind: 'call',
      file: 'progress.mjs',
      input: '["count",[]]',
      expected: '0',
    },
    {
      criterion: 3,
      title: '无效参数',
      kind: 'throws',
      file: 'progress.mjs',
      input: '["count",null]',
      expected: 'TypeError',
    },
  ],
}

test('只给需求，规划同步生成用例，失败后沿用原测试返工并交付', async (t) => {
  const { wait, approve } = await start(
    t,
    [
      actor('local', (req: AgentRun) => {
        if (req.kind === 'planner') {
          const schema = required(req.outputSchema, 'schema')
          assert('required' in schema && Array.isArray(schema.required))
          assert.ok(schema.required.includes('cases'))
          assert.match(req.prompt, /统计布尔清单/)
          return ok(JSON.stringify(projectDraft))
        }
        assert.doesNotMatch(req.prompt, /node:test|assert.deepStrictEqual/)
        assert.match(req.prompt, /导出 count/)
        if (!req.repairRound) return file('progress.mjs', 'export const count = xs => xs.length;')
        assert.match(req.prompt, /混合清单/)
        return file('progress.mjs', 'export const count = async xs => xs.filter(Boolean).length;')
      }),
    ],
    { ...generate, command: '统计布尔清单中的真值个数，空列表返回零，非数组报 TypeError。' }
  )
  const plan = await wait('awaiting_approval')
  const { suite, test: filename } = plan.orchestration.project
  assert.equal(suite.complete, true)
  assert.equal(suite.cases.length, 3)
  assert.equal(plan.orchestration.invocations.length, 1)
  await approve(plan)
  const { orchestration: state, workspacePath } = await wait('completed')
  const runs = state.evidence.filter((e: { gateId: string }) => e.gateId === 'node_test')
  assert.deepEqual(
    runs.map((e: { testHash: string }) => e.testHash),
    [suite.hash, suite.hash]
  )
  assert.deepEqual(
    runs[0].cases.map((c: { status: string }) => c.status),
    ['failed', 'passed', 'passed']
  )
  assert.equal(runs[1].tests, 3)
  assert.equal(state.invocations.length, 3)
  assert.equal(
    await readFile(path.join(workspacePath, 'progress.mjs'), 'utf8'),
    state.documents['progress.mjs']
  )
  await assert.rejects(readFile(path.join(workspacePath, filename)), { code: 'ENOENT' })
})

test('生成用例不能访问计划外文件，修正后内容检查和未覆盖条件保留人工确认', async (t) => {
  const draft = {
    ...projectDraft,
    steps: [step('交付标题和版本', 'ui.json')],
    acceptance: ['版本为 2', '包含标题', '视觉效果清晰'],
    cases: [
      { criterion: 1, title: '版本', kind: 'json', file: 'ui.json', input: '["version"]', expected: '2' },
      { criterion: 2, title: '标题', kind: 'contains', file: 'ui.json', input: '[]', expected: '任务进度' },
      { criterion: 2, title: '无占位符', kind: 'excludes', file: 'ui.json', input: '[]', expected: 'TODO' },
    ],
  }
  const { wait, approve } = await start(
    t,
    [
      actor('local', (req: { kind: string }) => {
        if (req.kind === 'planner')
          return ok(JSON.stringify({ ...draft, cases: [{ ...draft.cases[0], file: '../secret.json' }] }))
        if (req.kind === 'plan_repair') return ok(JSON.stringify(draft))
        return file('ui.json', '{"version":2,"title":"任务进度"}')
      }),
    ],
    generate
  )
  const plan = await wait('awaiting_approval')
  assert.equal(plan.orchestration.planning.repair, 'INVALID_TEST_CASE')
  assert.equal(plan.orchestration.policy.automation.autoDeliver, false)
  await approve(plan)
  const { orchestration: state, workspacePath } = await wait('awaiting_merge_approval')
  assert.equal(state.testResult.tests, 3)
  await assert.rejects(readFile(path.join(workspacePath, 'ui.json')), { code: 'ENOENT' })
})

test('文字需求不会执行代码或自动交付，用户测试优先于生成用例', async (t) => {
  const textTask = await start(
    t,
    [
      actor('writer', (req: { kind: string }) =>
        req.kind === 'planner' ? ok(JSON.stringify({ ...simple, cases: [] })) : ok('你好')
      ),
    ],
    generate
  )
  const plan = await textTask.wait('awaiting_approval')
  assert.equal(plan.orchestration.policy.automation, undefined)
  await textTask.approve(plan)
  await textTask.wait('awaiting_merge_approval')
  const chosen = await start(
    t,
    [
      actor('local', (req: { outputSchema: { properties: { cases: unknown } } }) => {
        assert.equal(req.outputSchema.properties.cases, undefined)
        return ok(JSON.stringify({ ...projectDraft, cases: undefined }))
      }),
    ],
    { planning: { ...generate.planning, test: 'local.test.mjs' } }
  )
  const {
    orchestration: { project },
  } = await chosen.wait('awaiting_approval')
  assert.equal(project.test, 'local.test.mjs')
  assert.equal(project.suite, undefined)
})

const webPlan = {
  ...simple,
  taskType: 'feature_development',
  deliverable: 'project',
  steps: [step('点击按钮更新计数', 'index.html')],
  acceptance: ['点击后显示 1'],
  cases: [
    {
      criterion: 1,
      title: '点击计数',
      kind: 'browser',
      file: 'index.html',
      input: '[["click","#add"]]',
      expected: '[["text","#count","1"]]',
    },
  ],
}

test('页面验收跨两种视口，手机失败后复用原场景，旧图和新图重启后仍能读取', async (t) => {
  const seen: unknown[][] = []
  const browser = async ({
    inputs,
    viewport,
    item,
  }: {
    inputs: Record<string, string>
    viewport: { width: number; name: string }
    item: { input: unknown[][] }
  }) => {
    const broken = inputs['index.html'].includes('broken')
    seen.push([viewport.width, item.input[0][1]])
    return {
      jpeg: Buffer.from(viewport.name + (broken ? 'before' : 'after')),
      issues: broken && viewport.width === 390 ? ['横向溢出 60px'] : [],
    }
  }
  const { wait, approve, request, route, restart } = await start(
    t,
    [
      actor('local', (req: AgentRun) => {
        if (req.kind === 'planner') return ok(JSON.stringify(webPlan))
        if (req.repairRound) assert.match(req.prompt, /手机.*横向溢出 60px/)
        return file('index.html', req.repairRound ? '<main>fixed</main>' : '<main>broken</main>')
      }),
    ],
    generate,
    null,
    browser
  )
  await approve(await wait('awaiting_approval'))
  const { orchestration: s } = await wait('completed')
  assert.deepEqual(seen, [
    [1280, '#add'],
    [390, '#add'],
    [1280, '#add'],
    [390, '#add'],
  ])
  assert.equal(s.repairs[0].reason, 'browser_test')
  const runs = s.evidence.filter((e: { gateId: string }) => e.gateId === 'browser_test')
  assert.deepEqual(
    runs.map((e: { validity: unknown }) => e.validity),
    ['superseded', 'valid']
  )
  assert.equal(runs[0].testHash, runs[1].testHash)
  await restart()
  const image = async (shot: { imageId: string }) =>
    Buffer.from(
      (await request(`${route}/screenshots/${shot.imageId}`)).image.split(',')[1],
      'base64'
    ).toString()
  assert.equal(await image(runs[0].screenshots[1]), '手机before')
  assert.equal(await image(runs[1].screenshots[1]), '手机after')
})

test('禁止模型提供执行脚本，截图缺失时不写入也不要求成员盲目返工', async (t) => {
  const { wait, approve } = await start(
    t,
    [
      actor('local', (req: AgentRun) => {
        if (req.kind === 'planner')
          return ok(
            JSON.stringify({
              ...webPlan,
              cases: [{ ...webPlan.cases[0], input: '[["evaluate","alert(1)"]]' }],
            })
          )
        if (req.kind === 'plan_repair') {
          assert.match(req.prompt, /第1项用例 浏览器动作或断言格式错误/)
          return ok(JSON.stringify(webPlan))
        }
        return file('index.html', '<main>demo</main>')
      }),
    ],
    generate,
    null,
    async () => ({ issues: [], unavailable: true })
  )
  const plan = await wait('awaiting_approval')
  assert.equal(plan.orchestration.planning.repair, 'INVALID_TEST_CASE')
  await approve(plan)
  const { orchestration: s, workspacePath } = await wait('needs_revision')
  assert.equal(s.failureReason, 'TEST_INCOMPLETE')
  assert.equal(s.repairs, undefined)
  await assert.rejects(readFile(path.join(workspacePath, 'index.html')), { code: 'ENOENT' })
})

const takeover = (...ids: unknown[]) => ({
  selection: { candidates: ids, preferred: ids, autoHandoff: true },
})

test('规划连接未建立时改派一次，额度耗尽的同组猫猫不再参与', async (t) => {
  const ids = ['neko:gemini-4-carbon-medium', 'neko:gemini-4-neon-medium', 'codex']
  const { wait, approve } = await start(
    t,
    [
      actor(ids[0], () => ({ status: 'not_started', reason: 'NEKO_WEEKLY_LIMIT' })),
      actor(ids[1], () => assert.fail('共享额度')),
      actor('codex', (req: { kind: string }) =>
        req.kind === 'planner' ? ok(JSON.stringify(simple)) : ok('完成')
      ),
    ],
    takeover(...ids)
  )
  const ready = await wait('awaiting_approval')
  assert.equal(ready.orchestration.handoffs.planning.to, 'codex')
  assert.equal(ready.orchestration.assignments.respond, 'codex')
  assert.deepEqual(ready.orchestration.standby, {})
  await approve(ready)
  const { orchestration: s } = await wait('awaiting_merge_approval')
  assert.deepEqual(
    s.invocations.map((c: { agentId: string }) => c.agentId),
    [ids[0], 'codex', 'codex']
  )
  assert.equal(s.reservations[0].status, 'released')
})

test('并行一侧额度耗尽，只交接未完成步骤，原计划与另一侧成果保持不变', async (t) => {
  const draft = { ...simple, strategy: 'parallel_split', steps: [step('开头'), step('结尾')] }
  const { wait, approve, restart, request } = await start(
    t,
    [
      actor('a', (req: { kind: string }) =>
        req.kind === 'planner'
          ? ok(JSON.stringify(draft))
          : { status: 'failed', reason: 'NEKO_QUOTA_EXHAUSTED' }
      ),
      actor('b', () => ok('完整结尾')),
      actor('c', () => ok('补写开头')),
      actor('out', () => assert.fail('列表之外')),
    ],
    takeover('a', 'b', 'c')
  )
  const ready = await wait('awaiting_approval')
  assert.deepEqual(ready.orchestration.standby, { left: ['c'], right: ['c'] })
  await approve(ready)
  const { orchestration: s } = await wait('awaiting_merge_approval')
  assert.deepEqual(s.assignments, { left: 'a', right: 'b' })
  assert.equal(s.planHash, ready.orchestration.planHash)
  assert.equal(s.handoffs.left.to, 'c')
  assert.equal(s.handoffs.left.invocationId, s.invocations[1].id)
  assert.deepEqual(
    s.invocations.map((c: { agentId: string }) => c.agentId),
    ['a', 'a', 'b', 'c']
  )
  assert.equal(s.documents['result.md'], '补写开头\n\n完整结尾')
  assert.ok(s.executionLeases.every((l: { status: string }) => l.status === 'released'))
  await restart()
  assert.equal((await request(tasks)).tasks[0].author, 'c')
  assert.equal((await wait('awaiting_merge_approval')).orchestration.handoffs.left.from, 'a')
})

test('计划确认前额度变化，备用成员直接执行并通过生成测试，保持原交付审批', async (t) => {
  const primary = actor('a', () => ok(JSON.stringify(projectDraft)))
  const { wait, approve } = await start(
    t,
    [
      primary,
      actor('b', () => file('progress.mjs', 'export const count = list => list.filter(Boolean).length;')),
    ],
    { ...generate, ...takeover('a', 'b') }
  )
  const plan = await wait('awaiting_approval')
  primary.health = { status: 'unavailable', reason: 'QUOTA_EXHAUSTED' }
  await approve(plan)
  const { orchestration: s } = await wait('completed')
  assert.deepEqual(
    s.invocations.map((c: { agentId: string }) => c.agentId),
    ['a', 'b']
  )
  assert.equal(s.handoffs.respond.reason, 'QUOTA_EXHAUSTED')
  assert.equal(s.testResult.tests, 3)
  assert.equal(s.approvals.at(-1).approvedBy, 'engine')
})

test('结果不明、没有调用预算或未允许交接时不改派，备用也失败时停止', async (t) => {
  for (const [outcome, enabled, maxCalls, expected] of [
    ['unknown', true, 4, 2],
    ['not_started', true, 2, 2],
    ['not_started', false, 4, 2],
    ['not_started', true, 5, 3],
  ]) {
    const failure = { status: outcome, reason: 'CODEX_NOT_READY' }
    const { wait, approve } = await start(
      t,
      [
        actor('a', (req: { kind: string }) =>
          req.kind === 'planner' ? ok(JSON.stringify(simple)) : failure
        ),
        actor('b', () => failure),
        actor('c', () => ok('不应再试')),
      ],
      { selection: { ...takeover('a', 'b', 'c').selection, autoHandoff: enabled }, budgets: { maxCalls } }
    )
    await approve(await wait('awaiting_approval'))
    const { orchestration: s } = await wait('blocked')
    assert.equal(s.invocations.length, expected)
    assert.equal(s.blockedReason, outcome === 'unknown' ? 'EXTERNAL_OUTCOME_UNKNOWN' : 'CODEX_NOT_READY')
    assert.equal(!!s.handoffs, expected === 3)
  }
})

test('审查连接未建立，独立接手不回派作者，也不追加付费调用', async (t) => {
  const draft = { ...simple, strategy: 'review_loop', steps: [step('写作'), step('核对')] }
  const { wait, approve } = await start(
    t,
    [
      actor('writer', (req: { kind: string }) =>
        req.kind === 'planner' ? ok(JSON.stringify(draft)) : ok('已准备好。')
      ),
      actor('reviewer', () => ({ status: 'not_started', reason: 'CODEX_NOT_READY' })),
      actor('paid', () => assert.fail('不得付费接手'), { priced: true, metered: true, current: () => true }),
      actor('other', () => ok('PASS')),
    ],
    {
      ...takeover('writer', 'reviewer', 'paid', 'other'),
      budgets: { maxCost: { amount: 1, currency: 'CNY' } },
      unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] },
    },
    null,
    null,
    { allowedKinds: ['unknown_quota'] }
  )
  const plan = await wait('awaiting_approval')
  const review = plan.orchestration.decisions.find((d: { nodeId: string }) => d.nodeId === 'review')
  assert.ok(review.candidates.some((c: { agentId: string }) => c.agentId === 'paid'))
  assert.deepEqual(plan.orchestration.standby.review, ['other'])
  await approve(plan)
  const { orchestration: s } = await wait('awaiting_merge_approval')
  assert.equal(s.reviews[0].agentId, 'other')
  assert.equal(s.handoffs.review.from, 'reviewer')
  assert.equal(s.invocations.filter((c: { agentId: string }) => c.agentId === 'writer').length, 2)
})
