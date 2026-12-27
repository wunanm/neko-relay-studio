import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import type { JobRecord } from '../contracts.mjs'
import { fixture, tasks, waitFor } from './fixture.mts'

const file = (name: string, content: string) => `<<<FILE: ${name}>>>\n${content}\n<<<END_FILE>>>`
const reply = (summary: string) => ({ status: 'succeeded', summary, usage: { input: 10, output: 5 } })
const action = (task: JobRecord, extra = {}) => ({
  idempotencyKey: task.updatedAt,
  expectedUpdatedAt: task.updatedAt,
  ...extra,
})
const merge = (task: JobRecord) =>
  action(task, { gate: 'merge', subjectHash: task.orchestration.subjectHash, decision: 'approve' })
const members = ['one', 'two']
const team = (run: unknown) =>
  members.map((agentId) => ({
    agentId,
    modelId: `mock-${agentId}`,
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    run,
  }))

async function project(
  t: import('node:test').TestContext,
  {
    automation,
    ...spec
  }: { automation?: { maxReworks: number; autoDeliver: boolean }; [field: string]: unknown },
  run: unknown,
  setup?: (disk: (name: string) => string) => unknown
) {
  const { request, input, restart } = await fixture(t, null, { localAgents: team(run) })
  const disk = (name: string) => path.join(input.workspacePath, name)
  if (setup) await setup(disk)
  const { task } = await request(
    tasks,
    { ...input, mode: 'custom', automation, project: { members, files: ['main.mjs'], ...spec } },
    201
  )
  const route = `${tasks}/${task.id}`
  const approve = action(task, {
    gate: 'plan',
    planHash: task.orchestration.planHash,
    planVersion: 1,
    decision: 'approve',
  })
  await request(`${route}/approval`, approve)
  return {
    request,
    disk,
    route,
    restart,
    wait: (status: string, timeout = 6000) => waitFor(request, route, status, timeout),
  }
}

test('首次快照之前也可以补充项目要求，确认修订计划后才读取与执行', async (t) => {
  const { request, input } = await fixture(t, null, {
    localAgents: team(({ prompt }: { prompt: string }) => {
      assert.match(prompt, /补充条件/)
      return reply(file('main.mjs', 'export default true'))
    }),
  })
  const { task } = await request(
    tasks,
    { ...input, mode: 'custom', project: { strategy: 'single', members: ['one'], files: ['main.mjs'] } },
    201
  )
  const route = `${tasks}/${task.id}`
  const { task: next } = await request(
    `${route}/amend`,
    action(task, { note: '补充条件', maxCalls: task.orchestration.policy.budgets.maxCalls })
  )
  assert.equal(next.orchestration.invocations.length, 0)
  await request(
    `${route}/approval`,
    action(next, { gate: 'plan', decision: 'approve', planHash: next.orchestration.planHash, planVersion: 2 })
  )
  await waitFor(request, route, 'awaiting_merge_approval')
})

test('讨论补充需求生成待确认计划，保留逐次候选，旧审批不可复用', async (t) => {
  let calls = 0
  const { request, route, wait, restart, disk } = await project(
    t,
    { strategy: 'single', members: ['one'] },
    ({ prompt }: { prompt: string }) => {
      if (++calls === 2) assert.match(prompt, /改成绿色/)
      return reply(file('main.mjs', `export default ${calls}`))
    },
    (disk: (arg1: string) => string) => writeFile(disk('main.mjs'), 'export default 0')
  )
  const first = await wait('awaiting_merge_approval')
  const input = action(first, {
    note: '改成绿色',
    maxCalls: Math.max(2, first.orchestration.policy.budgets.maxCalls),
  })
  await request(`${route}/amend`, { ...input, maxCalls: 999 }, 409)
  const { task } = await request(`${route}/amend`, input)
  assert.equal(task.orchestration.status, 'awaiting_approval')
  assert.equal(task.orchestration.planVersion, 2)
  assert.equal(task.orchestration.documents, undefined)
  assert.equal(task.orchestration.replans[0].previous['main.mjs'].trim(), 'export default 1')
  await request(`${route}/approval`, merge(first), 409)
  assert.equal(calls, 1)
  await restart()
  await request(
    `${route}/approval`,
    action(task, { gate: 'plan', decision: 'approve', planVersion: 2, planHash: task.orchestration.planHash })
  )
  const second = await wait('awaiting_merge_approval')
  assert.deepEqual(
    second.orchestration.attempts.map((a: { files: Record<string, string> }) => a.files['main.mjs'].trim()),
    ['export default 1', 'export default 2']
  )
  assert.equal(await readFile(disk('main.mjs'), 'utf8'), 'export default 0')
  const done = await request(`${route}/approval`, merge(second))
  await request(`${route}/amend`, action(done.task, { note: '再改', maxCalls: 12 }), 409)
})

test('编排工作台共享文件与 Diff，保留公开摘要和缓存记录，旧审批接口不接管任务', async (t) => {
  const { request, route, wait, restart } = await project(
    t,
    { strategy: 'single', members: ['one'] },
    ({ onDelta }: { onDelta: (arg1: unknown) => void }) => {
      onDelta({ type: 'message_delta', textDelta: 'candidate' })
      onDelta({ type: 'reasoning_delta', summaryDelta: '核对接口' })
      return {
        ...reply(file('main.mjs', 'export const done=true;')),
        usage: { input: 90, output: 7, cached: 60 },
      }
    },
    (disk: (arg1: string) => string) => writeFile(disk('main.mjs'), 'export const done=false;')
  )
  const ready = await wait('awaiting_merge_approval')
  const tools = `tasks/${ready.id}`
  await request(`${tools}/tree`)
  await request(`${tools}/file?path=main.mjs`)
  await request(`${tools}/diff`)
  await request(`${tools}/git/checkpoint`, {}, 409)
  assert.equal((await request(`${tools}/review`, {}, 409)).code, 'LEGACY_WRITE_BLOCKED')
  await restart()
  const { task } = await request(route)
  assert.equal(task.updatedAt, ready.updatedAt)
  assert.equal(task.orchestration.invocations[0].publicSummary, '核对接口')
  assert.equal(task.orchestration.invocations[0].usage.cached, 60)
})

test('单人开发在候选快照上运行真实 Node 测试，确认后才落盘，重放不重复写', async (t) => {
  const { request, disk, route, wait, restart } = await project(
    t,
    {
      strategy: 'single',
      members: ['one'],
      test: 'main.test.mjs',
    },
    ({ prompt }: { prompt: string }) => {
      assert.match(prompt, /old version/)
      assert.doesNotMatch(prompt, /node:assert/)
      return reply(file('main.mjs', 'export const sum = (a,b) => a+b;'))
    },
    async (disk: (arg1: string) => string) => {
      await writeFile(disk('main.mjs'), '// old version')
      await writeFile(
        disk('main.test.mjs'),
        "import test from 'node:test';import assert from 'node:assert/strict';" +
          "import {sum} from './main.mjs';test('addition',()=>assert.equal(sum(2,3),5));"
      )
    }
  )
  const ready = await wait('awaiting_test')
  await request(`${route}/test`, action(ready, { subjectHash: ready.orchestration.subjectHash }))
  const checked = await wait('awaiting_merge_approval')
  assert.equal(checked.orchestration.evidence.at(-1).tests, 1)
  assert.equal(await readFile(disk('main.mjs'), 'utf8'), '// old version')
  await restart()
  const done = await request(`${route}/approval`, merge(checked))
  assert.equal(done.task.orchestration.status, 'completed')
  assert.match(await readFile(disk('main.mjs'), 'utf8'), /=> a\+b/)
  await writeFile(disk('main.mjs'), 'user edit')
  await request(`${route}/approval`, merge(checked))
  assert.equal(await readFile(disk('main.mjs'), 'utf8'), 'user edit')
})

test('串行接力继承前稿，工作区冲突阻止整批写入', async (t) => {
  const { request, route, disk, wait } = await project(
    t,
    { strategy: 'relay', files: ['a.txt', 'b.txt'] },
    ({ agentId, prompt }: { agentId: string; prompt: string }) => {
      if (agentId === 'two') assert.match(prompt, /from-one/)
      return reply(`${file('a.txt', `from-${agentId}`)}\n${file('b.txt', agentId)}`)
    }
  )
  const ready = await wait('awaiting_merge_approval')
  assert.match(ready.orchestration.documents['a.txt'], /from-two/)
  await writeFile(disk('b.txt'), 'other')
  await request(`${route}/approval`, merge(ready), 409)
  await assert.rejects(readFile(disk('a.txt')), { code: 'ENOENT' })
  assert.equal(await readFile(disk('b.txt'), 'utf8'), 'other')
})

for (const strategy of ['parallel_split', 'hybrid'])
  test(`${strategy} 同时派发、逆序结束、分开结算`, async (t) => {
    const barrier = Promise.withResolvers()
    const { request, route, wait, disk } = await project(
      t,
      { strategy, secondFiles: ['sub/view.txt'] },
      async ({ nodeId, prompt }: { nodeId: string; prompt: string }) => {
        if (nodeId === 'contract') return reply('shared-interface')
        if (strategy === 'hybrid') assert.match(prompt, /shared-interface/)
        if (nodeId === 'left') await barrier.promise
        else barrier.resolve(undefined)
        return reply(
          nodeId === 'left' ? file('main.mjs', 'export const v = 2;') : file('sub/view.txt', 'view')
        )
      }
    )
    const ready = await wait('awaiting_merge_approval')
    const state = ready.orchestration
    assert.equal(state.invocations.length, strategy === 'hybrid' ? 3 : 2)
    assert.ok(state.invocations.every((c: { status: string }) => c.status === 'succeeded'))
    assert.ok(state.executionLeases.every((l: { status: string }) => l.status === 'released'))
    assert.equal((await request(`${route}/ledger`)).ledger.length, state.invocations.length)
    await request(`${route}/approval`, merge(ready))
    assert.equal(await readFile(disk('sub/view.txt'), 'utf8'), 'view\n')
    assert.match(await readFile(disk('main.mjs'), 'utf8'), /v = 2/)
  })

test('赛马选定一个候选，其余结果不进入验收', async (t) => {
  const { request, route, wait } = await project(
    t,
    { strategy: 'race', files: ['v.txt'] },
    ({ nodeId }: { nodeId: string }) => reply(file('v.txt', nodeId))
  )
  const choice = await wait('awaiting_selection')
  assert.equal(choice.orchestration.documents, undefined)
  await request(`${route}/select`, action(choice, { nodeId: 'right' }))
  const result = await wait('awaiting_merge_approval')
  assert.deepEqual(result.orchestration.documents, { 'v.txt': 'right\n' })
  assert.equal(result.orchestration.evidence[0].nodeId, 'right')
})

test('先到先得取消另一赛道，迟到的结果不得覆盖获胜版本', async (t) => {
  const { wait } = await project(
    t,
    { strategy: 'race', racePolicy: 'first_success', files: ['v.txt'] },
    async ({ signal, nodeId }: { signal: AbortSignal; nodeId: string }) => {
      if (nodeId === 'left')
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      return reply(file('v.txt', nodeId))
    }
  )
  const { orchestration: state } = await wait('awaiting_merge_approval')
  assert.equal(state.winner, 'right')
  assert.equal(state.outputs.left, undefined)
  assert.equal(state.documents['v.txt'], 'right\n')
})

test('独立审查退回文件再复审，越界文件与语法错误不能进入交付', async (t) => {
  let calls = 0
  const { wait } = await project(
    t,
    { strategy: 'review_loop' },
    ({ kind, prompt }: { kind: string; prompt: string }) => {
      calls++
      if (calls >= 3) assert.match(prompt, /wrong value/)
      if (kind === 'review') return reply(calls === 2 ? 'REVISE: wrong value' : 'PASS')
      return reply(file('main.mjs', `export default ${calls}`))
    }
  )
  // The review loop launches two implementations and two reviews.
  const { orchestration: state } = await wait('awaiting_merge_approval', 30000)
  assert.match(state.documents['main.mjs'], /default 3/)
  assert.equal(state.reviews.length, 2)
  for (const [name, code] of [
    ['other.txt', 'WRITE_OUT_OF_SCOPE'],
    ['main.mjs', 'INVALID_SYNTAX'],
  ]) {
    const blocked = await project(t, { strategy: 'single', members: ['one'] }, () =>
      reply(file(name, 'const /'))
    )
    assert.equal((await blocked.wait('failed')).orchestration.failureReason, code)
  }
})

test('取消并行任务后，两份迟到的结果均不交付', async (t) => {
  const late = Promise.withResolvers()
  const { request, route, wait } = await project(
    t,
    { strategy: 'parallel_split', secondFiles: ['view.txt'] },
    async ({ nodeId }: { nodeId: string }) => {
      await late.promise
      return reply(file(nodeId === 'left' ? 'main.mjs' : 'view.txt', '// cancelled'))
    }
  )
  const running = await wait('running')
  const stop = await request(`${route}/cancel`, action(running))
  assert.equal(stop.task.orchestration.cancellation.unresolvedInvocationIds.length, 2)
  late.resolve(undefined)
  const { orchestration: state } = await wait('cancelled')
  assert.equal(state.documents, undefined)
  assert.ok(state.executionLeases.every((lease: { status: string }) => lease.status === 'released'))
  assert.equal(state.cancellation.unresolvedInvocationIds.length, 0)
})

test('重启后未确认的调用进入待结算，不重放、不释放未知调用的执行槽', async (t) => {
  let calls = 0
  const { wait, restart } = await project(
    t,
    { strategy: 'single', members: ['one'] },
    async ({ signal }: { signal: AbortSignal }) => {
      calls++
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      return { status: 'unknown' }
    }
  )
  await wait('running')
  for (let i = 0; i < 2; i++) {
    await restart()
    const { orchestration: state } = await wait('blocked')
    assert.equal(state.blockedReason, 'EXTERNAL_OUTCOME_UNKNOWN')
    assert.equal(state.reservations[0].status, 'pending_settlement')
    assert.equal(state.executionLeases[0].status, 'held')
    assert.equal(calls, 1)
  }
})

test('可解析的错误实现仍会被真实失败测试挡住', async (t) => {
  const { route, disk, request, wait } = await project(
    t,
    { strategy: 'single', members: ['one'], test: 'main.test.mjs' },
    () => reply(file('main.mjs', 'export default 4;')),
    (disk: (arg1: string) => string) =>
      writeFile(
        disk('main.test.mjs'),
        "import test from 'node:test';import assert from 'node:assert/strict';" +
          "import value from './main.mjs';test('expected 5',()=>assert.equal(value,5));"
      )
  )
  const ready = await wait('awaiting_test')
  await request(`${route}/test`, action(ready, { subjectHash: ready.orchestration.subjectHash }))
  const rejected = await wait('failed')
  assert.equal(rejected.orchestration.evidence.at(-1).status, 'failed')
  assert.equal(rejected.orchestration.evidence.at(-1).tests, 1)
  await request(`${route}/approval`, merge(rejected), 409)
  await assert.rejects(readFile(disk('main.mjs')), { code: 'ENOENT' })
})

const automatic = {
  strategy: 'single',
  members: ['one'],
  test: 'main.test.mjs',
  automation: { autoDeliver: true, maxReworks: 2 },
}
const setupTest = (disk: (arg1: string) => string) =>
  writeFile(
    disk('main.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';" +
      "import value from './main.mjs';test('expected 5',()=>assert.equal(value,5));"
  )

test('语法错误和测试失败共用返工上限，重新独立审查后等待手动交付', async (t) => {
  const { wait, disk, request, route } = await project(
    t,
    {
      ...automatic,
      strategy: 'review_loop',
      members,
      automation: { maxReworks: 2, autoDeliver: false },
    },
    ({ kind, repairRound, prompt }: { kind: string; repairRound: number; prompt: string }) => {
      if (kind === 'review') return reply('PASS')
      if (repairRound === 1) assert.match(prompt, /语法错误/)
      if (repairRound === 2) assert.match(prompt, /expected 5/)
      return reply(
        file('main.mjs', ['export default (', 'export default 3;', 'export default 5;'][repairRound ?? 0])
      )
    },
    setupTest
  )
  const checked = await wait('awaiting_merge_approval')
  const state = checked.orchestration
  assert.deepEqual(
    state.repairs.map((r: { reason: string }) => r.reason),
    ['syntax', 'node_test']
  )
  assert.equal(state.reviews.length, 1)
  assert.equal(state.invocations.filter((i: { kind: string }) => i.kind === 'review').length, 1)
  assert.equal(state.reviews[0].subjectHash, state.subjectHash)
  await assert.rejects(readFile(disk('main.mjs')), { code: 'ENOENT' })
  await request(`${route}/approval`, merge(checked))
  assert.equal(await readFile(disk('main.mjs'), 'utf8'), 'export default 5;\n')
})

test('复测仍失败则待修改，保留两轮失败证据且不写项目', async (t) => {
  const { wait, disk } = await project(
    t,
    { ...automatic, automation: { autoDeliver: true, maxReworks: 1 } },
    () => reply(file('main.mjs', 'export default 3;')),
    setupTest
  )
  const { orchestration: state } = await wait('needs_revision')
  assert.equal(state.failureReason, 'REWORK_LIMIT')
  assert.equal(state.invocations.length, 2)
  assert.deepEqual(
    state.evidence
      .filter((e: { gateId: string }) => e.gateId === 'node_test')
      .map((e: { validity: unknown }) => e.validity),
    ['superseded', 'valid']
  )
  await assert.rejects(readFile(disk('main.mjs')), { code: 'ENOENT' })
})

test('自动交付也要核对基线，不覆盖用户修改', async (t) => {
  let target: string
  const { wait, disk } = await project(
    t,
    automatic,
    async () => {
      await writeFile(target, '// edited during task')
      return reply(file('main.mjs', 'export default 5;'))
    },
    async (disk: (arg1: string) => string) => {
      target = disk('main.mjs')
      await setupTest(disk)
    }
  )
  const { orchestration: state } = await wait('awaiting_merge_approval')
  assert.equal(state.blockedReason, undefined)
  assert.equal(state.approvals.length, 1)
  assert.equal(await readFile(disk('main.mjs'), 'utf8'), '// edited during task')
})

test('没有有效测试不得开启自动写入，空跑也不返工', async (t) => {
  const { input, request } = await fixture(t)
  const invalid = await request(
    tasks,
    {
      ...input,
      automation: automatic.automation,
      project: { strategy: 'single', members: ['one'], files: ['main.mjs'] },
    },
    400
  )
  assert.equal(invalid.code, 'INVALID_AUTOMATION')
  const { wait } = await project(
    t,
    automatic,
    () => reply(file('main.mjs', 'export default 5;')),
    (disk: (arg1: string) => string) =>
      writeFile(disk('main.test.mjs'), "import test from 'node:test'; test.skip('ignored',()=>{});")
  )
  const { orchestration: state } = await wait('needs_revision')
  assert.equal(state.failureReason, 'TEST_INCOMPLETE')
  assert.equal(state.invocations.length, 1)
})

test('先测后审，错误候选不浪费审查，审查退回后复测复审才交付', async (t) => {
  const { wait, disk } = await project(
    t,
    { ...automatic, strategy: 'review_loop', members },
    ({ kind, repairRound, prompt }: { kind: string; repairRound: number; prompt: string }) => {
      if (repairRound === 1) assert.match(prompt, /不要硬编码/)
      if (repairRound === 2) assert.match(prompt, /预期 5，实际 4/)
      if (kind === 'review') {
        assert.match(prompt, /"verification":\{"status":"passed","tests":1/)
        return reply(
          repairRound
            ? 'PASS'
            : 'REVISE: ' +
                JSON.stringify({
                  file: 'main.mjs',
                  input: ['value', 2],
                  expected: 6,
                  criterion: '检查项目',
                  issue: '不要硬编码',
                })
        )
      }
      return reply(
        file(
          'main.mjs',
          [
            'export const value = n => 5; export default value(1);',
            'export const value = n => n + 3; export default value(1);',
            'export const value = n => n + 4; export default value(1);',
          ][repairRound ?? 0]
        )
      )
    },
    setupTest
  )
  const { orchestration: state } = await wait('completed')
  assert.deepEqual(
    state.repairs.map((r: { reason: string }) => r.reason),
    ['review', 'node_test']
  )
  assert.deepEqual(
    state.reviews.map((r: { passed: boolean }) => r.passed),
    [false, true]
  )
  assert.equal(state.reviews.at(-1).subjectHash, state.subjectHash)
  assert.equal(
    await readFile(disk('main.mjs'), 'utf8'),
    'export const value = n => n + 4; export default value(1);\n'
  )
})

test('定制开发仅重审失败节点，复用原候选，确认新计划后运行并重新测试', async (t) => {
  const calls: unknown[] = []
  const { request, route, wait, disk } = await project(
    t,
    { ...automatic, members, strategy: 'review_loop' },
    ({ kind, prompt }: { kind: string; prompt: string }) => {
      if (kind === 'review') assert.match(prompt, /"verification":\{"status":"passed","tests":1/)
      calls.push(kind)
      if (kind === 'review') return reply(calls.length === 2 ? 'unclear' : 'PASS')
      return reply(file('main.mjs', 'export default 5;'))
    },
    setupTest
  )
  const failed = await wait('failed')
  assert.equal(failed.orchestration.failureReason, 'INVALID_REVIEW')
  assert.equal(failed.orchestration.testResult.status, 'passed')
  assert.deepEqual(failed.replan.rerun, ['review'])
  assert.equal(failed.replan.reviewOnly, true)
  assert.equal(failed.replan.renewal.resetClock, true)
  assert.equal(failed.replan.renewal.maxCalls, failed.orchestration.policy.budgets.maxCalls)
  await request(`${route}/replan`, action(failed, { reviewer: 'one' }), 403)
  await request(`${route}/replan`, action(failed))
  const ready = await wait('awaiting_approval')
  assert.equal(ready.orchestration.startedAt, undefined)
  assert.equal(ready.orchestration.policy.automation.autoDeliver, false)
  assert.deepEqual(ready.orchestration.documents, failed.orchestration.documents)
  assert.equal(calls.length, 2)
  await request(
    `${route}/approval`,
    action(ready, {
      gate: 'plan',
      planHash: ready.orchestration.planHash,
      planVersion: 2,
      decision: 'approve',
    })
  )
  const ok = await wait('awaiting_merge_approval')
  assert.deepEqual(calls, ['execution', 'review', 'review'])
  assert.equal(ok.orchestration.testResult.status, 'passed')
  assert.equal(ok.orchestration.reviews.at(-1).passed, true)
  await assert.rejects(readFile(disk('main.mjs')), { code: 'ENOENT' })
})

test('选择替代审查人仅在新计划获批后生效，保留独立性和候选快照', async (t) => {
  const calls: unknown[][] = []
  const localAgents = ['a', 'b', 'c'].map((agentId) => ({
    agentId,
    modelId: agentId,
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    run: async ({ kind }: { kind: string }) => {
      calls.push([kind, agentId])
      if (kind === 'execution') return reply(file('main.mjs', 'export default 5;'))
      return agentId === 'b'
        ? { status: 'failed', reason: 'OUTPUT_LIMIT', usage: { input: 50, output: 50 } }
        : reply('PASS')
    },
  }))
  const { request, input } = await fixture(t, null, { localAgents })
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'custom',
      project: { strategy: 'review_loop', members: ['a', 'b'], files: ['main.mjs'] },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const approve = (t: JobRecord) =>
    request(
      `${route}/approval`,
      action(t, {
        gate: 'plan',
        decision: 'approve',
        planHash: t.orchestration.planHash,
        planVersion: t.orchestration.planVersion,
      })
    )
  await approve(task)
  const failed = await waitFor(request, route, 'failed')
  assert.deepEqual(failed.replan.reviewers, ['c'])
  await request(`${route}/replan`, action(failed, { reviewer: 'c' }))
  const ready = await waitFor(request, route, 'awaiting_approval')
  assert.equal(ready.orchestration.plan.nodes.at(-1).selection.pinned, 'c')
  assert.equal(calls.length, 2)
  await approve(ready)
  const checked = await waitFor(request, route, 'awaiting_merge_approval')
  assert.deepEqual(calls, [
    ['execution', 'a'],
    ['review', 'b'],
    ['review', 'c'],
  ])
  assert.deepEqual(checked.orchestration.documents, failed.orchestration.documents)
})

test('错误反例不会误触发自动返工或绕过审查，特殊键按 JSON 传入隔离区', async (t) => {
  const { wait, disk } = await project(
    t,
    { ...automatic, strategy: 'review_loop', members },
    ({ kind }: { kind: string }) => {
      if (kind === 'review')
        return reply(
          'REVISE: ' +
            JSON.stringify({
              file: 'main.mjs',
              input: ['balance', { ['__proto__']: 8 }],
              expected: 6,
              criterion: '检查项目',
              issue: '怀疑展开后键丢失',
            })
        )
      return reply(
        file('main.mjs', 'export function balance(x){return {...x}["__proto__"]-2};export default 5;')
      )
    },
    setupTest
  )
  const stopped = await wait('failed')
  const s = stopped.orchestration
  assert.equal(s.failureReason, 'REVIEW_UNPROVEN')
  assert.equal(s.reviews[0].probe.status, 'matched')
  assert.equal(s.invocations.length, 2)
  assert.equal(stopped.replan.reviewOnly, true)
  await assert.rejects(readFile(disk('main.mjs')), { code: 'ENOENT' })
})

test('测试通过但审查返工用尽，只允许重审，不重置已用返工数', async (t) => {
  const { wait } = await project(
    t,
    { ...automatic, members, strategy: 'review_loop', automation: { maxReworks: 1, autoDeliver: false } },
    ({ kind }: { kind: string }) =>
      kind === 'review'
        ? reply(
            'REVISE: ' +
              JSON.stringify({
                file: 'main.mjs',
                input: ['value', 2],
                expected: 6,
                criterion: '检查项目',
                issue: '错误常量',
              })
          )
        : reply(file('main.mjs', 'export const value = n => 5; export default value(1);')),
    setupTest
  )
  const held = await wait('needs_revision')
  assert.equal(held.orchestration.failureReason, 'REWORK_LIMIT')
  assert.equal(held.orchestration.repairs.length, 1)
  assert.deepEqual(held.replan.rerun, ['review'])
  assert.equal(held.replan.reviewOnly, true)
})
