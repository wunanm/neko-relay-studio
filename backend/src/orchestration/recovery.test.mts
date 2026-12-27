import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mts'

const ok = (summary: string) => ({ status: 'succeeded', summary })
const model = (agentId: string, run: unknown) => ({
  agentId,
  modelId: agentId,
  providerId: 'demo',
  connection: { connectionId: agentId, configVersion: 1, accountKey: 'demo' },
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  run,
})
const file = (name: string, content: string) => ok(`<<<FILE: ${name}>>>\n${content}\n<<<END_FILE>>>`)

async function start(
  t: import('node:test').TestContext,
  members: unknown,
  extra = {},
  adapters = {},
  setup?: (disk: (file: string) => string) => unknown
) {
  const { input, request, restart } = await fixture(t, null, { localAgents: members, ...adapters })
  const disk = (name: string) => path.join(input.workspacePath, name)
  await setup?.(disk)
  const { task } = await request(tasks, { ...input, ...extra }, 201)
  const route = `${tasks}/${task.id}`
  const wait = (status: string) => waitFor(request, route, status)
  const control = (name: string, current: { updatedAt: string }, fields = {}, code = 200) =>
    request(
      `${route}/${name}`,
      { expectedUpdatedAt: current.updatedAt, idempotencyKey: name + code, ...fields },
      code
    )
  const approve = async () => {
    const plan = await wait('awaiting_approval')
    await control('approval', plan, {
      gate: 'plan',
      decision: 'approve',
      planVersion: 1,
      planHash: plan.orchestration.planHash,
    })
  }
  return { wait, approve, control, disk, restart, route, request }
}

test('离线不消耗调用次数，重启后无需打开任务页，联网从第二步继续', async (t) => {
  let online = true
  const ran: string[] = []
  const members = [
    model('a', () => {
      ran.push('a')
      online = false
      return file('a.txt', '初稿')
    }),
    model('b', ({ prompt }: { prompt: string }) => {
      ran.push('b')
      assert.match(prompt, /初稿/)
      return file('a.txt', '终稿')
    }),
  ]
  const { approve, wait, restart } = await start(
    t,
    members,
    { project: { strategy: 'relay', members: ['a', 'b'], files: ['a.txt'] }, budgets: { maxCalls: 2 } },
    { isOnline: () => online }
  )
  await approve()
  const saved = await wait('reconnecting')
  assert.equal(saved.orchestration.invocations.length, 1)
  await restart()
  online = true
  for (let i = 0; i < 80 && ran.length < 2; i++) await delay(50)
  assert.deepEqual(ran, ['a', 'b'])
  const { orchestration: s } = await wait('awaiting_merge_approval')
  assert.equal(s.documents['a.txt'], '终稿\n')
  assert.deepEqual(s.decisions.find((d: { kind: string }) => d.kind === 'recovery').kept, ['respond'])
})

test('请求未发出时自动重连，已释放旧预留且不重复提交', async (t) => {
  let calls = 0
  const { approve, wait } = await start(
    t,
    [model('a', () => (++calls === 1 ? { status: 'not_started', reason: 'NETWORK_ERROR' } : ok('可用')))],
    { mode: 'single', singleAgent: 'a' }
  )
  await approve()
  const { orchestration: s } = await wait('awaiting_merge_approval')
  assert.equal(calls, 2)
  assert.equal(s.reservations[0].status, 'released')
  assert.equal(s.documents['result.md'], '可用')
})

test('并行执行时退出，确认旧调用停止后仅重做缺失一侧，保留未结算费用和幂等性', async (t) => {
  const calls: string[] = []
  const members = [
    model('a', () => {
      calls.push('a')
      return file('a.txt', 'A')
    }),
    model('b', async ({ signal }: { signal: AbortSignal }) => {
      calls.push('b')
      if (calls.filter((c) => c === 'b').length === 1) {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        return { status: 'unknown' }
      }
      return file('b.txt', 'B')
    }),
  ]
  const { approve, request, wait, control, restart, route } = await start(t, members, {
    project: { strategy: 'parallel_split', members: ['a', 'b'], files: ['a.txt'], secondFiles: ['b.txt'] },
  })
  await approve()
  for (let i = 0; i < 100 && !(await request(route)).task.orchestration.outputs?.left; i++) await delay(15)
  await restart()
  const stopped = await wait('blocked')
  const s = stopped.orchestration
  assert.equal(s.outputs.left.files['a.txt'], 'A\n')
  assert.equal(s.blockedReason, 'EXTERNAL_OUTCOME_UNKNOWN')
  const old = s.invocations.find((c: { status: string }) => c.status === 'unknown')
  assert.equal(old.agentId, 'b')
  const action = { decision: 'retry', confirmedStopped: true, invocationIds: [old.id] }
  await control('recover', stopped, { ...action, invocationIds: [] }, 409)
  assert.deepEqual(calls, ['a', 'b'])
  await control('recover', stopped, action)
  const done = await wait('awaiting_merge_approval')
  await control('recover', stopped, action)
  assert.deepEqual(calls, ['a', 'b', 'b'])
  assert.deepEqual(done.orchestration.documents, { 'a.txt': 'A\n', 'b.txt': 'B\n' })
  assert.equal(
    done.orchestration.executionLeases.find((h: { invocationId: string }) => h.invocationId === old.id)
      .status,
    'released'
  )
  assert.equal(
    done.orchestration.reservations.find((h: { invocationId: string }) => h.invocationId === old.id).status,
    'pending_settlement'
  )
  assert.notEqual(done.orchestration.invocations.at(-1).id, old.id)
})

test('重启时发现工作区已变化，保留磁盘修改且不再发送请求', async (t) => {
  let online = false,
    calls = 0
  const { approve, wait, restart, disk } = await start(
    t,
    [
      model('a', () => {
        calls++
        return file('a.txt', '代写')
      }),
    ],
    { project: { strategy: 'single', members: ['a'], files: ['a.txt'] } },
    { isOnline: () => online },
    (disk: (file: string) => string) => writeFile(disk('a.txt'), '原文')
  )
  await approve()
  await wait('reconnecting')
  await writeFile(disk('a.txt'), '用户新内容')
  online = true
  await restart()
  assert.equal((await wait('blocked')).orchestration.blockedReason, 'WORKSPACE_CHANGED')
  assert.equal(calls, 0)
  assert.equal(await readFile(disk('a.txt'), 'utf8'), '用户新内容')
})

test('生成的浏览器测试中断后恢复验收，不再调用规划和开发成员', async (t) => {
  const draft = {
    deliverable: 'project',
    strategy: 'single',
    taskType: 'feature_development',
    difficulty: 'low',
    why: '单页',
    acceptance: ['显示标题'],
    steps: [{ goal: '开发标题', files: ['index.html'] }],
    cases: [
      {
        criterion: 1,
        title: '显示标题',
        kind: 'browser',
        file: 'index.html',
        input: '[]',
        expected: '[["visible","h1"]]',
      },
    ],
  }
  const calls: unknown[] = []
  const started = Promise.withResolvers()
  let first = true
  const browser = async ({ signal }: { signal: AbortSignal }) => {
    if (first) {
      first = false
      started.resolve(undefined)
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    }
    return { issues: [], jpeg: Buffer.from('render') }
  }
  const { approve, wait, restart, disk } = await start(
    t,
    [
      model('a', (req: { kind: string }) => {
        calls.push(req.kind)
        return req.kind === 'planner' ? ok(JSON.stringify(draft)) : file('index.html', '<h1>主页</h1>')
      }),
    ],
    {
      mode: 'smart',
      planning: { generateTests: true, proposeFiles: true },
      automation: { maxReworks: 1, autoDeliver: true },
    },
    { browser }
  )
  await approve()
  await started.promise
  await restart()
  const { orchestration: s } = await wait('completed')
  assert.deepEqual(calls, ['planner', 'execution'])
  assert.equal(s.testResult.screenshots.length, 2)
  assert.equal(await readFile(disk('index.html'), 'utf8'), s.documents['index.html'])
})

test('核对停止时文件发生变化，释放原执行槽并等待修订，不能直接重发', async (t) => {
  let calls = 0
  const { approve, wait, control, disk } = await start(
    t,
    [
      model('a', () => {
        calls++
        return { status: 'unknown' }
      }),
    ],
    { project: { strategy: 'single', members: ['a'], files: ['a.txt'] } }
  )
  await approve()
  const blocked = await wait('blocked')
  await writeFile(disk('a.txt'), '新的内容')
  await control('recover', blocked, {
    decision: 'retry',
    confirmedStopped: true,
    invocationIds: [blocked.orchestration.invocations[0].id],
  })
  const conflict = await wait('blocked')
  assert.equal(conflict.orchestration.blockedReason, 'WORKSPACE_CHANGED')
  assert.equal(conflict.orchestration.executionLeases[0].status, 'released')
  assert.deepEqual(conflict.replan.changed, ['a.txt'])
  const { task: next } = await control('replan', conflict)
  assert.equal(next.orchestration.status, 'awaiting_approval')
  assert.equal(calls, 1)
})
