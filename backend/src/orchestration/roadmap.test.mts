import { taskFixture } from './sparseFixture.mjs'
import { required } from '../required.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, tasks, waitFor } from './fixture.mjs'
import { createCatTeam } from './catAgents.mjs'
import { teamPlan } from './team.mjs'
const ids = ['4-carbon', '4-neon', '4-hydrogen', 'helium'].flatMap((stem) =>
  ['low', 'medium', 'high', 'xhigh']
    .slice(0, stem === '4-carbon' ? 3 : 4)
    .map((tier) => `neko:gemini-${stem}-${tier}`)
)
test('Gemini 全部 15 档按目录原值派发，刷新合流且不会触发推理', async () => {
  let scans = 0,
    rows = [...ids, 'neko:claude-sonnet', 'neko:gemini-new-high']
  const sent: string[] = []
  const cats = createCatTeam({
    detect: async () => ({ neko: true }),
    models: async () => {
      scans++
      return rows.map((id) => ({ id }))
    },
    quota: async () => ({ text: 'Gemini Models\tWeekly\t90%\nGemini Models\tFive Hour\t80%' }),
    invoke: async ({ model }) => {
      sent.push(model)
      return { rawResponse: 'ok' }
    },
  })
  await Promise.all(cats.members.map(() => cats.refresh(true)))
  assert.equal(scans, 1)
  assert.equal(sent.length, 0)
  assert.deepEqual(cats.members.map((a) => a.agentId).sort(), [...ids].sort())
  for (const id of ids) {
    const member = required(
      cats.members.find((a) => a.agentId === id),
      'member'
    )
    assert.equal((await member.run({ prompt: 'ok', bindAccount: () => true })).status, 'succeeded')
  }
  assert.deepEqual(sent, ids)
  rows = ids.slice(0, 11)
  await cats.refresh(true)
  assert.equal(cats.members.filter((a) => a.health.status === 'available').length, 11)
  rows = []
  await cats.refresh(true)
  assert.ok(cats.members.every((a) => a.health.status === 'unavailable'))
})
test('停止全部不触发重复取消，不恢复已停止任务', async (t) => {
  const { request, input, restart } = await fixture(t)
  for (const key of ['one', 'two']) await request(tasks, { ...input, idempotencyKey: key }, 201)
  const stop = 'orchestration/stop-all'
  await request(stop, {}, 403)
  assert.equal((await request(stop, { confirmed: true })).stopped.length, 2)
  await restart()
  assert.equal((await request(stop, { confirmed: true })).stopped.length, 0)
  assert.ok((await request(tasks)).tasks.every((t: { status: string }) => t.status === 'cancelled'))
})
test('文本团队拒绝任何写入权限及同一模型换档兼职', async (t) => {
  const { request, input } = await fixture(t)
  const planning = { textOnly: true, files: [], references: [], proposeFiles: false, generateTests: false }
  for (const extra of [{ native: true }, { files: ['x'] }, { generateTests: true }, { proposeFiles: true }])
    assert.equal(
      (await request(tasks, { ...input, mode: 'smart', team: {}, planning: { ...planning, ...extra } }, 400))
        .code,
      'TEXT_ONLY'
    )
  assert.equal(
    (await request(tasks, { ...input, collaboration: { author: ids[0], reviewer: ids[1] } }, 400)).code,
    'INVALID_COLLABORATION'
  )
  assert.throws(
    () =>
      teamPlan(
        taskFixture({ orchestration: { planning } }),
        { steps: [{ duty: 'developer', after: [], files: ['x'] }], deliverable: 'text' },
        2
      ),
    { code: 'WRITE_OUT_OF_SCOPE' }
  )
})

test('daily budgets / final call contention, stale limit updates, restart and unknown cost', async (t) => {
  let runs = 0
  const a = {
    agentId: 'a',
    modelId: 'a',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    run: async () => {
      runs++
      return { status: 'succeeded', summary: 'ok' }
    },
  }
  const { request, input, restart } = await fixture(t, null, { localAgents: [a] })
  const url = 'orchestration/budgets',
    limit = { version: 0, day: { calls: 1 }, members: { a: { calls: 1 } } }
  await request(url, limit)
  await request(url, limit, 409)
  const create = async (idempotencyKey: string) => {
    const { task } = await request(
      tasks,
      { ...input, idempotencyKey, mode: 'single', singleAgent: 'a', approvalPolicy: { plan: 'auto' } },
      201
    )
    return task.id
  }
  const ids = await Promise.all(['a', 'b'].map(create))
  for (let i = 0; i < 100; i++) {
    const statuses = await Promise.all(
      ids.map(async (id) => (await request(`${tasks}/${id}`)).task.orchestration.status)
    )
    if (statuses.includes('blocked') && statuses.includes('awaiting_merge_approval')) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(runs, 1)
  await restart()
  assert.equal((await request(url)).usage.day.calls, 1)
  await request(url, { version: 1, day: { cny: 10 }, members: {} })
  const stopped = await waitFor(request, `${tasks}/${await create('c')}`, 'blocked')
  assert.equal(stopped.orchestration.blockedReason, 'DAILY_COST_UNKNOWN')
  assert.equal(runs, 1)
})

import { mkdir, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { changeReview, guarded } from './exploration.mjs'
test('探索基线 / 500 个文件、零预填路径、三人修复与审查、函数复测及确认写回', async (t) => {
  const ok = (value: unknown) => ({
    status: 'succeeded',
    summary: typeof value === 'string' ? value : JSON.stringify(value),
  })
  const calls = []
  const people = ['backend', 'frontend', 'reviewer'].map((agentId, i) => ({
    agentId,
    modelId: agentId,
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run({ kind, prompt }: { kind: string; prompt: string }) {
      calls.push(kind)
      if (kind === 'planner') {
        assert.ok(prompt.includes('brokenPercent') && !prompt.includes('DO_NOT_SEND'))
        return ok({
          strategy: 'team',
          deliverable: 'project',
          taskType: 'bug_fix',
          difficulty: 'medium',
          why: '分离显示与计算',
          acceptance: ['正确显示50%'],
          steps: [['backend', 'math.mjs'], ['frontend', 'format.mjs'], ['reviewer']].map(
            ([duty, file], i) => ({
              slot: i + 1,
              duty,
              files: file ? [file] : [],
              goal: duty,
              after: i === 1 ? [1] : [],
            })
          ),
          cases: [
            {
              criterion: 1,
              title: '百分比',
              kind: 'call',
              file: 'format.mjs',
              input: '["label",0.5]',
              expected: '"50%"',
            },
          ],
        })
      }
      if (kind === 'review') return ok('PASS')
      return ok({
        tool: 'write',
        path: i ? 'format.mjs' : 'math.mjs',
        done: true,
        content: i
          ? "import {percent} from './math.mjs';export function label(n){return percent(n)+'%'}"
          : 'export function percent(n){return Math.round(n*100)}',
      })
    },
  }))
  const { request, input } = await fixture(t, null, { localAgents: people })
  const root = path.join(input.workspacePath, '测试 项目')
  await mkdir(root)
  const file = (p: string) => path.join(root, p)
  for (let i = 0; i < 500; i++) await writeFile(file(`module${i}.js`), `export const id=${i}`)
  await writeFile(file('private.js'), 'brokenPercent DO_NOT_SEND')
  await writeFile(file('math.mjs'), 'export function brokenPercent(n){return n}')
  await writeFile(
    file('format.mjs'),
    "import {brokenPercent} from './math.mjs';export const label=brokenPercent"
  )
  const { task } = await request(
    tasks,
    {
      ...input,
      workspacePath: root,
      command: '修复 brokenPercent 导致显示错误',
      mode: 'smart',
      planning: {
        engineering: true,
        proposeFiles: true,
        generateTests: true,
        exploration: { exclude: ['private.js'] },
      },
      team: {
        mode: 'fixed',
        size: 3,
        parallelism: 2,
        roles: { backend: 'backend', frontend: 'frontend', reviewer: 'reviewer' },
      },
      automation: { maxReworks: 2, autoDeliver: false },
      selection: { candidates: people.map((a) => a.agentId) },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const plan = await waitFor(request, route, 'awaiting_approval')
  assert.equal(plan.orchestration.planning.discovery.visited, 502)
  const approve = {
    gate: 'plan',
    decision: 'approve',
    expectedUpdatedAt: plan.updatedAt,
    planVersion: 1,
    planHash: plan.orchestration.planHash,
    idempotencyKey: 'approve',
  }
  await writeFile(file('module1.js'), 'drift')
  assert.equal((await request(`${route}/approval`, approve, 409)).code, 'WORKSPACE_CHANGED')
  await writeFile(file('module1.js'), 'export const id=1')
  await request(`${route}/approval`, approve)
  const ready = await waitFor(request, route, 'awaiting_merge_approval', 20000)
  assert.equal(ready.orchestration.reviews[0].passed, true)
  assert.equal(ready.orchestration.testResult.tests, 1)
  assert.equal(ready.orchestration.testResult.engine, 'QuickJS WASM')
  assert.match(await readFile(file('math.mjs'), 'utf8'), /brokenPercent/)
  const commit = {
    gate: 'merge',
    decision: 'approve',
    expectedUpdatedAt: ready.updatedAt,
    subjectHash: ready.orchestration.subjectHash,
    idempotencyKey: 'merge',
  }
  await writeFile(file('module2.js'), 'drift')
  assert.equal((await request(`${route}/approval`, commit, 409)).code, 'WORKSPACE_CHANGED')
  assert.match(await readFile(file('math.mjs'), 'utf8'), /brokenPercent/)
  await writeFile(file('module2.js'), 'export const id=2')
  await request(`${route}/approval`, commit)
  assert.match(await readFile(file('math.mjs'), 'utf8'), /Math.round/)
  assert.equal(calls.length, 4)
})
test('跨界检查 / 只报告唯一的同内容移动，拒绝原测试与依赖文件', () => {
  const entry = { sha256: 'same', size: 4 }
  const report = changeReview(
    [
      { path: 'a.js', type: 'deleted', before: entry },
      { path: 'b.js', type: 'added', after: entry },
    ],
    [],
    []
  )
  assert.equal(report[0].renamePeer, 'b.js')
  assert.equal(report[1].review, 'integration')
  for (const file of ['Cargo.lock', 'package.json', 'src/a.test.js', 'private/x', 'test_a.py', '.env'])
    assert.ok(guarded(file, ['private']))
})

test('探索基线 / 获批后从未预载的模块检索、读取、在隔离草稿自测并重开验收', async (t) => {
  const prompts: string[] = []
  const replies = [
    {
      strategy: 'team',
      deliverable: 'project',
      taskType: 'bug_fix',
      difficulty: 'low',
      why: '修复加一',
      acceptance: ['输入 2 返回 3'],
      steps: [{ slot: 1, duty: 'developer', files: ['main.ts'], goal: '采用已有实现', after: [] }],
      cases: [
        { criterion: 1, title: '加一', kind: 'call', file: 'main.ts', input: '["add",2]', expected: '3' },
      ],
    },
    { tool: 'search', query: 'increment' },
    { tool: 'read', path: 'lib.ts' },
    {
      tool: 'write',
      path: 'main.ts',
      content: "import {increment} from './lib.js';export const add=increment",
    },
    { tool: 'test' },
    { tool: 'finish' },
  ]
  const agent = {
    agentId: 'one',
    modelId: 'one',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    run: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt)
      return { status: 'succeeded', summary: JSON.stringify(replies.shift() ?? {}) }
    },
  }
  const { request, input, restart } = await fixture(t, null, { localAgents: [agent] })
  const root = path.join(input.workspacePath, 'src')
  await mkdir(root)
  await writeFile(path.join(root, 'lib.ts'), 'export const increment=(n:number)=>n+1')
  await writeFile(path.join(root, 'main.ts'), 'export const brokenAdd=(n:number)=>n')
  await writeFile(path.join(root, 'keys.ts'), 'const password="increment_DO_NOT_SEND"')
  await writeFile(path.join(root, 'bad.ts'), 'export const increment="DO_NOT_SEND"')
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'smart',
      workspacePath: root,
      command: '修复 brokenAdd',
      planning: {
        engineering: true,
        proposeFiles: true,
        generateTests: true,
        exploration: { exclude: ['bad.ts'] },
      },
      team: { mode: 'fixed', size: 1, parallelism: 1 },
      selection: { candidates: ['one'] },
      budgets: { maxCalls: 12, maxWallMs: 60000 },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const plan = await waitFor(request, route, 'awaiting_approval')
  assert.deepEqual(plan.orchestration.planning.discovery.matched, ['main.ts'])
  await restart()
  await request(`${route}/approval`, {
    gate: 'plan',
    decision: 'approve',
    expectedUpdatedAt: plan.updatedAt,
    planVersion: 1,
    planHash: plan.orchestration.planHash,
    idempotencyKey: 'approve',
  })
  const ready = await waitFor(request, route, 'awaiting_merge_approval', 20000)
  assert.equal(prompts.length, 6)
  assert.doesNotMatch(prompts.join(''), /DO_NOT_SEND/)
  assert.doesNotMatch(prompts[0], /lib\.ts/)
  assert.match(prompts[2], /lib\.ts/)
  assert.match(prompts[3], /n\+1/)
  assert.match(prompts[5], /QuickJS WASM/)
  assert.equal(ready.orchestration.testResult.engine, 'QuickJS WASM')
  assert.equal(ready.orchestration.testResult.status, 'passed')
  assert.match(await readFile(path.join(root, 'main.ts'), 'utf8'), /brokenAdd/)
})

test('历史模型 / 重开保留原名和档位，已知及未知型号一律不可派发', async (t) => {
  const { archiveFixture } = await import('../archiveFixture.mjs')
  const { input, request, restart } = await fixture(t)
  const dataFile = path.join(input.workspacePath, 'tasks.json')
  const records = ['neko:gemini-retired-high', 'helium', 'carbon'].map((nekoModel) => ({
    ...archiveFixture(input.workspacePath),
    id: nekoModel,
    nekoModel,
  }))
  const contents = JSON.stringify(records)
  await writeFile(dataFile, contents)
  await restart()
  const archive = await request('tasks')
  assert.deepEqual(
    archive.tasks.map((task: { nekoModel?: string }) => task.nekoModel),
    records.map((task) => task.nekoModel)
  )
  for (const task of records) {
    const result = await request(`tasks/${encodeURIComponent(task.id)}/dispatch`, {}, 409)
    assert.equal(result.code, 'LEGACY_READ_ONLY')
  }
  assert.equal(await readFile(dataFile, 'utf8'), contents)
})
test('当前模型 / 被拒绝后不换档、不重发', async () => {
  const models: string[] = []
  const cats = createCatTeam({
    detect: async () => ({ neko: true }),
    models: async () => ids.map((id) => ({ id })),
    quota: async () => ({ text: 'Gemini Models\tWeekly\t90%\nGemini Models\tFive Hour\t80%' }),
    invoke: async ({ model }) => {
      models.push(model)
      throw new Error('rejected')
    },
  })
  await cats.refresh(true)
  const member = required(
    cats.members.find((agent) => agent.agentId === 'neko:gemini-4-carbon-high'),
    'member'
  )
  assert.equal(
    (await member.run({ kind: 'consultation', prompt: 'ok', bindAccount: () => true })).status,
    'unknown'
  )
  assert.deepEqual(models, [member.agentId])
})
