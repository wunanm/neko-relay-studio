import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runtimePaths } from '../localPaths.mts'
import { required } from '../required.mts'
import { createCatTeam } from './drivers/antigravity/agent.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { binding, digest, installFlights } from './flights.mts'
import { interrupted } from './graph.mts'
import { seal } from './inbox.mts'
import { callFixture, stateFixture, taskFixture } from './sparseFixture.mts'
import { transition } from './workflow.mts'

function team(invoke?: NonNullable<Parameters<typeof createCatTeam>[0]>['invoke']) {
  const cats = createCatTeam({
    detect: async () => ({ neko: true }),
    models: async () => cats.members.map((m) => ({ id: m.agentId })),
    quota: async () => ({ text: 'Gemini Models\tWeekly\t75%\tsoon\nGemini Models\tFive Hour\t80%\tsoon' }),
    invoke,
  })
  return cats
}

// Exercise Node's actual AbortSignal/child exit ordering. Never run a model CLI.
function localChild(
  t: import('node:test').TestContext,
  spawnStub?: (arg1: { signal: AbortSignal }) => EventEmitter
) {
  const original = childProcess.spawn,
    previous = runtimePaths.agy,
    children: (EventEmitter & {
      exitCode?: number | null
      signalCode?: string | null
      kill?: () => unknown
    })[] = []
  runtimePaths.agy = process.execPath
  const mock = t.mock.method(
    childProcess,
    'spawn',
    (
      exe: unknown,
      args: string[],
      opts: import('node:child_process').SpawnOptions & { signal: AbortSignal }
    ) => {
      assert.equal(exe, process.execPath)
      assert.ok(args.includes('--sandbox'))
      const child = spawnStub
        ? spawnStub(opts)
        : original(process.execPath, ['-e', 'process.stdin.resume();setInterval(()=>{},1000)'], opts)
      children.push(child)
      return child
    }
  )
  syncBuiltinESMExports()
  t.after(() => {
    for (const c of children) if (c.exitCode === null && !c.signalCode) c.kill?.()
    mock.mock.restore()
    syncBuiltinESMExports()
    runtimePaths.agy = previous
  })
  return children
}

test('取消猫猫快照任务后自动结束，只释放执行名额，重启和重复取消都不重发', async (t) => {
  const children = localChild(t)
  const cats = team()
  const { request, input, restart } = await fixture(t, null, { localAgents: cats.members })
  const { task } = await request(
    tasks,
    { ...input, mode: 'single', singleAgent: cats.members[0].agentId, approvalPolicy: { plan: 'auto' } },
    201
  )
  const route = `${tasks}/${task.id}`
  for (let i = 0; i < 150 && !children.length; i++) await delay(20)
  assert.equal(children.length, 1)
  const closed = new Promise((resolve) => children[0].once('exit', resolve))
  const live = await waitFor(request, route, 'running')
  const command = { idempotencyKey: 'stop-1', expectedUpdatedAt: live.updatedAt }
  await request(`${route}/cancel`, command)
  await closed
  const { orchestration: s } = await waitFor(request, route, 'cancelled', 2500)
  assert.deepEqual(s.cancellation.unresolvedInvocationIds, [])
  assert.equal(s.invocations.length, 1)
  const [call] = s.invocations
  assert.equal(call.status, 'cancelled')
  assert.equal(call.providerCallState, 'unknown')
  assert.equal(call.confirmedStoppedBy, 'cli_exit')
  assert.equal(call.usage, undefined)
  assert.equal(call.billedMicros, undefined)
  assert.equal(s.attempts[0].status, 'cancelled')
  assert.equal(s.nodeStates[call.nodeId].status, 'cancelled')
  assert.equal(s.executionLeases[0].status, 'released')
  assert.ok(s.reservations.some((r: { status: string }) => r.status === 'pending_settlement'))
  const ledger = async () => (await request(`${route}/ledger`)).ledger
  const rows = await ledger()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].phase, 'pending_usage')
  await request(`${route}/cancel`, command)
  await restart()
  assert.deepEqual((await request(route)).task.orchestration, s)
  assert.deepEqual(await ledger(), rows)
  assert.equal(children.length, 1)
  const posting = {
    idempotencyKey: 'receipt',
    expectedUpdatedAt: (await request(route)).task.updatedAt,
    reference: 'fixture-final',
    outcome: 'executed',
    usage: { input: 21, output: 7 },
    invocationId: call.id,
    confirmed: true,
  }
  await request(`${route}/reconcile`, posting)
  await request(`${route}/reconcile`, posting)
  const final = (await request(route)).task.orchestration
  assert.equal(final.status, 'cancelled')
  assert.equal(final.invocations[0].settlements.length, 1)
  assert.equal(final.invocations[0].usage.input, 21)
  assert.equal(children.length, 1)
})

test('收到 AbortError 不能提前释放名额，缺少退出码与退出信号时不能推断已停止', async (t) => {
  const children = localChild(t, ({ signal }: { signal: AbortSignal }) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    })
    signal.addEventListener('abort', () =>
      child.emit('error', Object.assign(Error('abort'), { code: 'ABORT_ERR' }))
    )
    return child
  })
  const controller = new AbortController()
  let done = false
  const result = team()
    .members[0].run({ signal: controller.signal, prompt: 'test', bindAccount: () => true })
    .finally(() => {
      done = true
    })
  for (let i = 0; i < 150 && !children.length; i++) await delay(20)
  assert.equal(children.length, 1)
  controller.abort()
  await delay(40)
  children[0].emit('close', null, null)
  assert.equal(done, false)
  assert.deepEqual(await result, { status: 'unknown' })
})

test('取消后立即退出，关闭数据库前保存迟到的本地退出回执，重开不重发', async (t) => {
  let calls = 0
  const cats = team(async ({ signal }) => {
    assert(signal)
    calls++
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
    await delay(160)
    throw Object.assign(Error('stopped'), { code: 'AGY_INTERRUPTED', cliExited: true })
  })
  const { request, input, restart } = await fixture(t, null, { localAgents: cats.members })
  const { task } = await request(
    tasks,
    { ...input, mode: 'single', singleAgent: cats.members[0].agentId, approvalPolicy: { plan: 'auto' } },
    201
  )
  const route = `${tasks}/${task.id}`
  for (let i = 0; i < 150 && !calls; i++) await delay(20)
  assert.equal(calls, 1)
  const live = await waitFor(request, route, 'running')
  await request(`${route}/cancel`, { idempotencyKey: 'stop', expectedUpdatedAt: live.updatedAt })
  await restart()
  const { orchestration: s } = await waitFor(request, route, 'cancelled', 1000)
  assert.equal(s.invocations[0].confirmedStoppedBy, 'cli_exit')
  assert.equal(calls, 1)
})

test('已取消时不启动 CLI，只有中断异常时仍需确认', async () => {
  let invoked = 0
  const cats = team(async () => {
    invoked++
    throw Object.assign(Error('interrupted'), { code: 'AGY_INTERRUPTED' })
  })
  const member = cats.members[0]
  for (const run of ['run', 'runNative'] as const) {
    const request = {
      prompt: 'test',
      bindAccount: () => true,
      native: { workspacePath: '', onThread() {}, onEvent() {} },
      signal: AbortSignal.abort(),
    }
    const before = invoked
    assert.equal((await member[run](request)).status, 'not_started')
    assert.equal(invoked, before)
    const lost = await member[run]({ ...request, signal: new AbortController().signal })
    assert.equal(lost.status, 'unknown')
    assert.ok(!('cliExited' in lost && lost.cliExited))
  }
})

test('原生 CLI 退出只保留本轮用量，不接受中断输出', async () => {
  const cats = team(async () => {
    throw Object.assign(Error('stopped'), {
      code: 'AGY_INTERRUPTED',
      cliExited: true,
      usage: { input: 51, output: 13 },
    })
  })
  const result = await cats.members[0].runNative({
    signal: new AbortController().signal,
    native: {
      workspacePath: '',
      onThread() {},
      onEvent() {},
      threadId: 'a',
      totals: { input: 50, output: 10 },
    },
    bindAccount: () => true,
    prompt: 'test',
  })
  assert.deepEqual(result, {
    status: 'unknown',
    reason: 'AGY_INTERRUPTED',
    cliExited: true,
    usage: { input: 1, output: 3 },
  })
})

const now = '2026-12-20T00:00:00Z'
function invocation(id: string) {
  return {
    id,
    attemptId: id,
    nodeId: id,
    agentId: 'neko:gemini-4-neon-medium',
    modelId: 'gemini-4-neon-medium',
    providerId: 'antigravity',
    connection: { connectionId: 'agy' },
    effectivePermissions: {},
    startedAt: now,
    providerCallStartedAt: now,
    providerCallState: 'unknown',
    status: 'unknown',
    reason: 'AGY_INTERRUPTED',
  }
}
test('并行取消只释放确有退出记录的调用，重启后仍保留其余调用与待结算金额', () => {
  const a = { ...invocation('a'), cliExitedAt: now },
    b = invocation('b')
  const state = stateFixture({
    status: 'running',
    invocations: [a, b],
    attempts: [{ id: 'a' }, { id: 'b' }],
    nodeStates: { a: { currentAttemptId: 'a' }, b: { currentAttemptId: 'b' } },
    executionLeases: [a, b].map((c) => ({ invocationId: c.id, status: 'held' })),
    reservations: [a, b].map((c) => ({ invocationId: c.id, status: 'pending_settlement' })),
  })
  const partial = transition(state, { type: 'cancel' }, { now })
  assert.equal(required(partial, 'partial').status, 'cancelling')
  assert.deepEqual(
    required(required(partial, 'partial').cancellation, 'partial.cancellation').unresolvedInvocationIds,
    ['b']
  )
  assert.deepEqual(
    required(partial, 'partial').executionLeases.map((l) => l.status),
    ['released', 'held']
  )
  const again = interrupted(structuredClone(required(partial, 'cancelled state')), now)
  assert.equal(required(again, 'again').status, 'cancelling')
  assert.equal(required(again, 'again').invocations[1].status, 'unknown')
  required(again, 'again').invocations[1].cliExitedAt = now
  const end = transition(stateFixture(again), { type: 'cancelProgress' })
  assert.equal(required(end, 'end').status, 'cancelled')
  assert.ok(required(end, 'end').executionLeases.every((l) => l.status === 'released'))
  assert.ok(required(end, 'end').reservations.every((r) => r.status === 'pending_settlement'))
})

function stoppedFlight(t: import('node:test').TestContext, sent = true) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT NOT NULL)')
  const flights = installFlights(db, ':memory:')
  t.after(() => {
    flights.close()
    db.close()
  })
  const c = callFixture({ ...invocation('one'), status: 'running' })
  const task = taskFixture({
    id: 'task',
    orchestration: { status: 'cancelling', nodeStates: { one: { currentAttemptId: 'one' } } },
  })
  const stamp = binding(task, c),
    packet = JSON.stringify({ result: { status: 'unknown' } })
  db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(task.id, JSON.stringify(task))
  db.prepare(`INSERT INTO core_flights(id,task,binding,owner,deadline,pulse,stop,sent,packet,checksum,received)
    VALUES(?,?,?,?,?,?,1,?,?,?,?)`).run(
    c.id,
    task.id,
    stamp,
    process.pid,
    Date.now() + 10000,
    Date.now(),
    sent ? Date.now() : null,
    packet,
    digest(stamp + packet),
    Date.now()
  )
  db.prepare('INSERT INTO core_inbox(id,original,receiver,opened) VALUES(?,?,?,?)').run(
    c.id,
    process.pid,
    process.pid,
    Date.now()
  )
  return {
    db,
    observe: () =>
      flights.observe(
        task,
        c,
        AbortSignal.abort(),
        () => false,
        () => {}
      ),
    finish: (result: { status: string; reason: string; cliExited: boolean }) =>
      seal(db, c.id, stamp, { result }),
  }
}
test('原生执行器提前退出，取消仍读取迟到的停止回执，不消费工具或重发', async (t) => {
  const { db, observe, finish } = stoppedFlight(t)
  const result = { status: 'unknown', reason: 'AGY_INTERRUPTED', cliExited: true }
  const checking = observe()
  await delay(25)
  finish(result)
  assert.deepEqual(await checking, result)
  assert.equal(required(db.prepare('SELECT applying FROM core_inbox').get(), 'get').applying, null)
  db.exec("UPDATE core_inbox SET checksum='bad'")
  assert.deepEqual(await observe(), { status: 'unknown' })
})
test('原生取消先于发送许可时无需等待回执', async (t) => {
  assert.equal((await stoppedFlight(t, false).observe()).status, 'not_started')
})
