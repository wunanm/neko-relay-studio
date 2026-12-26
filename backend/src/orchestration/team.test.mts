import type { JobRecord } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, readFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mjs'

const ok = (summary: string) => ({
  status: 'succeeded',
  summary,
  usage: { input: 100, output: 20, cached: 75 },
})
const work = (duty: string, files: string[] = [], after: unknown[] = []) => ({
  duty,
  files,
  after,
  goal: `完成 ${files[0] || duty}`,
})
const plan = (steps: unknown, deliverable = 'project') =>
  ok(
    JSON.stringify({
      deliverable,
      strategy: 'team',
      taskType: 'feature_development',
      difficulty: 'medium',
      why: '拆分接口与页面',
      acceptance: ['显示进度'],
      steps,
    })
  )
const actor = (
  agentId: string,
  run: (req: { kind: string; prompt: string; images: string[] }) => Promise<object>,
  extra = {}
) => ({
  agentId,
  modelId: agentId,
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  run,
  ...extra,
})
const group = (mode: string, size: number, parallelism: number, roles = {}, alternates: string[] = []) => ({
  mode,
  size,
  parallelism,
  roles,
  alternates,
})
const action = (t: { updatedAt: string }, extra = {}) => ({
  expectedUpdatedAt: t.updatedAt,
  idempotencyKey: t.updatedAt,
  ...extra,
})
const approve = (t: JobRecord) =>
  action(t, {
    gate: 'plan',
    decision: 'approve',
    planHash: t.orchestration.planHash,
    planVersion: t.orchestration.planVersion,
  })
const requestFor = (
  input: { workspacePath: string; title: string; command: string; mode: string; idempotencyKey: string },
  localAgents: { agentId: string }[],
  team: {
    mode: string
    size: number
    parallelism: number
    roles: Record<string, unknown>
    alternates: string[]
  },
  extra = {}
) => ({
  ...input,
  mode: 'smart',
  selection: { candidates: localAgents.map((a) => a.agentId) },
  team,
  planning: { proposeFiles: true },
  ...extra,
})
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('指定三人，前后端并行，审查看到两份文件，确认后落盘', async (t) => {
  let active = 0,
    peak = 0
  const people = ['fish', 'neon', 'codex'].map((id) =>
    actor(id, async ({ kind, prompt }: { kind: string; prompt: string }) => {
      if (kind === 'planner')
        return plan([work('frontend', ['panel.js']), work('backend', ['api.js']), work('reviewer')])
      if (kind === 'review') {
        assert.equal(id, 'codex')
        assert.equal(active, 0)
        assert.match(prompt, /panel.js/)
        assert.match(prompt, /api.js/)
        return ok('PASS')
      }
      active++
      peak = Math.max(peak, active)
      await sleep(80)
      active--
      const file = id === 'fish' ? 'api.js' : 'panel.js'
      return ok(`<<<FILE: ${file}>>>\nexport default "${id}";\n<<<END_FILE>>>`)
    })
  )
  const { input, request, restart } = await fixture(t, null, { localAgents: people })
  const { task } = await request(
    tasks,
    requestFor(input, people, group('fixed', 3, 2, { fish: 'backend', neon: 'frontend', codex: 'reviewer' })),
    201
  )
  const route = `${tasks}/${task.id}`
  const pending = await waitFor(request, route, 'awaiting_approval')
  assert.deepEqual(pending.orchestration.assignments, { work1: 'neon', work2: 'fish', review: 'codex' })
  await restart()
  await request(`${route}/approval`, approve(pending))
  const ready = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(peak, 2)
  assert.equal(ready.orchestration.reviews[0].authorAttemptIds.length, 2)
  assert.equal((await request(`${route}/ledger`)).ledger.length, 4)
  await request(
    `${route}/approval`,
    action(ready, { gate: 'merge', decision: 'approve', subjectHash: ready.orchestration.subjectHash })
  )
  assert.match(await readFile(path.join(input.workspacePath, 'panel.js'), 'utf8'), /neon/)
})

test('指定四名成员，两人并发，人数、职责与预算分别校验', async (t) => {
  let active = 0,
    peak = 0
  const people = ['one', 'two', 'three', 'four', 'five'].map((id) =>
    actor(id, async ({ kind }: { kind: string }) => {
      if (kind === 'planner')
        return plan(
          Array.from({ length: 4 }, () => work('researcher')),
          'text'
        )
      active++
      peak = Math.max(active, peak)
      await sleep(40)
      active--
      return ok(id)
    })
  )
  const { input, request } = await fixture(t, null, { localAgents: people })
  const make = (team: {
    mode: string
    size: number
    parallelism: number
    roles: Record<string, unknown>
    alternates: string[]
  }) => requestFor(input, people, team)
  for (const invalid of [
    group('count', 6, 2),
    group('count', 3, 4),
    group('fixed', 5, 2, { one: 'reviewer', two: 'reviewer' }),
  ])
    await request(tasks, make(invalid), 400)
  const data = make(group('count', 4, 2))
  await request(tasks, { ...data, budgets: { maxCalls: 4 } }, 400)
  const { task } = await request(tasks, data, 201)
  const route = `${tasks}/${task.id}`
  const pending = await waitFor(request, route, 'awaiting_approval')
  await request(`${route}/approval`, approve(pending))
  const { orchestration: s } = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(peak, 2)
  assert.equal(new Set(s.invocations.map((c: { agentId: string }) => c.agentId)).size, 4)
  assert.equal(s.documents['result.md'].split('\n\n').length, 4)
})

test('规划修正无法为指定团队留下足够调用时，不再消耗一次规划', async (t) => {
  const people = ['a', 'b', 'c'].map((id) => actor(id, async () => plan([work('researcher')], 'text')))
  const { input, request } = await fixture(t, null, { localAgents: people })
  const { task } = await request(
    tasks,
    requestFor(input, people, group('count', 3, 2), { budgets: { maxCalls: 4 } }),
    201
  )
  const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'blocked')
  assert.equal(s.blockedReason, 'TEAM_SIZE')
  assert.equal(s.invocations.length, 1)
})

test('候补不算正式成员，暂停与重启后保持顺序与审批范围', async (t) => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers()
  const ids = ['a', 'b', 'c', 'reserve']
  const roster = ids.map((id) =>
    actor(id, async ({ kind }: { kind: string }) => {
      if (kind === 'planner')
        return plan([work('backend', ['a.js']), work('frontend', ['b.js']), work('reviewer')])
      if (id === 'a') {
        started.resolve(undefined)
        await release.promise
        return ok('<<<FILE: a.js>>>\nexport default 1;\n<<<END_FILE>>>')
      }
      if (id === 'b') return { status: 'not_started', reason: 'QUOTA_EXHAUSTED' }
      if (id === 'c') return ok('PASS')
      return ok('<<<FILE: b.js>>>\nexport default 2;\n<<<END_FILE>>>')
    })
  )
  const { request, input, restart } = await fixture(t, null, { localAgents: roster })
  const data = requestFor(
    input,
    roster,
    group('fixed', 3, 1, { a: 'backend', b: 'frontend', c: 'reviewer' }, ['reserve'])
  )
  const { task } = await request(tasks, data, 201)
  const route = `${tasks}/${task.id}`
  const pending = await waitFor(request, route, 'awaiting_approval')
  assert.deepEqual(pending.orchestration.teamIds, ids.slice(0, 3))
  await request(`${route}/approval`, approve(pending))
  await Promise.race([started.promise, sleep(1000)])
  const running = (await request(route)).task
  try {
    await request(`${route}/pause`, action(running))
  } finally {
    release.resolve(undefined)
  }
  for (
    let i = 0;
    i < 100 && (await request(route)).task.orchestration.invocations.at(-1).status === 'running';
    i++
  )
    await sleep(30)
  await restart()
  const paused = await waitFor(request, route, 'paused')
  await request(`${route}/resume`, action(paused))
  const { orchestration: s } = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(s.handoffs.work2.to, 'reserve')
  assert.equal(s.invocations.filter((c: { nodeId: string }) => c.nodeId === 'work1').length, 1)
  assert.deepEqual((await request(tasks)).tasks[0].teamIds, ['a', 'reserve', 'c'])
})

test('本机检索定位依赖，只把选中片段、引用与图片送给视觉规划成员，拒绝过期和越界引用', async (t) => {
  const seen: { kind: string; prompt: string; count: number }[] = []
  const people = [
    actor(
      'vision',
      async ({ kind, prompt, images }: { kind: string; prompt: string; images: string[] }) => {
        seen.push({ kind, prompt, count: images.length })
        assert.ok((await readFile(images[0])).length > 40)
        return kind === 'planner' ? plan([work('researcher')], 'text') : ok('ok')
      },
      { capabilities: { tags: ['text'], inputTypes: ['image', 'text'] } }
    ),
  ]
  const { input, request, restart } = await fixture(t, null, { localAgents: people })
  const save = (f: string, s: string) => writeFile(path.join(input.workspacePath, f), s)
  await mkdir(path.join(input.workspacePath, 'src'))
  await save('src/Panel.ts', "import {percent} from './math'; export const dashboard=percent(1,2)")
  await save('src/math.ts', 'export function percent(a,b){return a/b} // hiddenDependency')
  await save('notes.md', '产品约束 orange')
  await save('.env', 'dashboard password')
  await save('secrets.json', '{"dashboard":"missing"}')
  await save('config.js', 'export const api_key="dashboardSecret"')
  const scan = await request('orchestration/context', {
    workspacePath: input.workspacePath,
    query: 'dashboard',
  })
  assert.deepEqual(
    scan.items.map((i: { file: string }) => i.file),
    ['src/Panel.ts', 'src/math.ts']
  )
  assert.deepEqual(scan.items[0].dependencies, ['src/math.ts'])
  const { file, start, hash } = scan.items[0]
  const data = requestFor(input, people, group('auto', 1, 1), {
    context: {
      snippets: [{ file, start, hash }],
      files: ['notes.md'],
      images: [
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      ],
    },
  })
  await request(tasks, { ...data, context: { files: ['../escape.js'] } }, 400)
  await request(tasks, { ...data, context: { snippets: [{ file, start, hash: 'old' }] } }, 409)
  const { task } = await request(tasks, data, 201)
  const route = `${tasks}/${task.id}`
  const pending = await waitFor(request, route, 'awaiting_approval')
  await restart()
  await request(`${route}/approval`, approve(pending))
  await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(seen.length, 2)
  for (const row of seen) {
    assert.match(row.prompt, /dashboard/)
    assert.match(row.prompt, /orange/)
    assert.doesNotMatch(row.prompt, /hiddenDependency/)
    assert.equal(row.count, 1)
  }
})

test('多人审查退回后重新集成，复审绑定本轮所有实现', async (t) => {
  let reviews = 0
  const roster = ['frontend', 'backend', 'reviewer'].map((id) =>
    actor(id, async ({ kind, prompt }: { kind: string; prompt: string }) => {
      if (kind === 'planner')
        return plan([work('backend', ['a.js']), work('frontend', ['b.js']), work('reviewer')])
      if (kind === 'review') {
        if (!reviews++)
          return ok(
            'REVISE: ' +
              JSON.stringify({
                file: 'a.js',
                input: ['normalize', 0],
                expected: 0,
                criterion: '保留零值',
                issue: '缺少零值处理',
              })
          )
        assert.equal(prompt.match(/version2/g)?.length, 2)
        return ok('PASS')
      }
      const normalize = reviews ? 'x => x ?? 1' : 'x => x || 1'
      const body =
        'export default "version' +
        (reviews + 1) +
        '";' +
        (id === 'backend' ? `export const normalize = ${normalize};` : '')
      return ok(`<<<FILE: ${id === 'backend' ? 'a.js' : 'b.js'}>>>\n${body}\n<<<END_FILE>>>`)
    })
  )
  const { input, request } = await fixture(t, null, { localAgents: roster })
  await writeFile(
    path.join(input.workspacePath, 'smoke.test.mjs'),
    "import test from 'node:test';test('ok',()=>{});"
  )
  const extra = {
    command: '检查项目，normalize 应保留零值',
    planning: { proposeFiles: true, test: 'smoke.test.mjs' },
    automation: { maxReworks: 1, autoDeliver: false },
  }
  const { task } = await request(
    tasks,
    requestFor(
      input,
      roster,
      group('fixed', 3, 2, { frontend: 'frontend', backend: 'backend', reviewer: 'reviewer' }),
      extra
    ),
    201
  )
  const route = `${tasks}/${task.id}`
  await request(`${route}/approval`, approve(await waitFor(request, route, 'awaiting_approval')))
  const { orchestration: s } = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(reviews, 2)
  assert.equal(s.testResult.status, 'passed')
  assert.notDeepEqual(s.reviews[0].authorAttemptIds, s.reviews[1].authorAttemptIds)
  assert.equal(s.invocations.length, 7)
})
