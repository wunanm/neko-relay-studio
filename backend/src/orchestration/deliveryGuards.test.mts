import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { executionPaths, executionTier } from '../../../packages/protocol/index.mts'
import { errorInfo } from '../errorInfo.mts'
import { readRegularFileBounded } from '../security/safeFs.mts'
import { channelStream, subscribeChannel } from './channelStream.mts'
import { buildModules } from './moduleBuild.mts'

test('bounded reads respect identity, byte caps, protected paths and cancellation', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-bounded-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'mod.ts')
  const bytes = Buffer.alloc(65537, 65)
  await writeFile(file, bytes)
  assert.deepEqual(await readRegularFileBounded(root, 'mod.ts', {}, bytes.length), bytes)
  await assert.rejects(readRegularFileBounded(root, 'mod.ts', {}, bytes.length - 1))
  await assert.rejects(readRegularFileBounded(root, 'mod.ts', { protectedPaths: [file] }, bytes.length))
  await assert.rejects(readRegularFileBounded(root, 'mod.ts', {}, bytes.length, AbortSignal.abort()), {
    name: 'AbortError',
  })
})

test('single subscriber faults, overload and shutdown do not interrupt active clients', () => {
  const feed = channelStream()
  const received: string[] = []
  const stop = feed.connect(
    'one',
    null,
    () => ({}),
    (cursor) => {
      received.push(cursor)
    }
  )
  const failed = feed.connect(
    'one',
    null,
    () => ({}),
    (_cursor, d) => {
      if (!d.snapshot) throw Error('disconnect')
    }
  )
  for (const fault of ['slow', 'exception', 'error', 'closed']) {
    let destroyed = false,
      cleaned = 0
    const response = Object.assign(new EventEmitter(), {
      writableLength: fault === 'slow' ? 524289 : 0,
      writeHead() {},
      write() {
        if (fault === 'exception') throw Error('closed')
      },
      destroy() {
        destroyed = true
      },
    })
    subscribeChannel(
      response as unknown as ServerResponse,
      (_last, send) => {
        send('x', { resumed: true })
        return () => {
          cleaned++
        }
      },
      undefined
    )
    if (fault === 'error') response.emit('error', Error('closed'))
    response.emit('close')
    assert.equal(cleaned, 1)
    assert.equal(destroyed, fault !== 'closed')
  }
  for (let i = 1; i <= 1024; i++) feed.publish('one', { resumed: true })
  assert.equal(received.length, 1025)
  assert.deepEqual(
    received.map((v) => Number(v.split('.')[1])),
    Array.from({ length: 1025 }, (_, i) => i)
  )
  const deltas: object[] = []
  const leave = feed.connect(
    'one',
    received.at(-1),
    () => ({}),
    (_, d) => deltas.push(d)
  )
  feed.publish('one', { body: 'a'.repeat(1048576) })
  assert.deepEqual(deltas.at(-1), { invalidate: true })
  const reconnect = feed.connect(
    'one',
    received[1],
    () => ({ ok: true }),
    (_, d) => deltas.push(d)
  )
  assert.deepEqual(deltas.at(-1), { snapshot: { ok: true } })
  stop()
  failed()
  leave()
  reconnect()
  feed.close()
  assert(!feed.has('one'))
})
test('read-only sibling resolution does not widen delivered files or expose isolated functions', async () => {
  for (const name of ['required', 'errorInfo']) {
    const file = `src/${name}.test.mts`
    const input = { [file]: `import {f} from './${name}.mts'; f()` }
    const local = {
      read: async (p: string) => (p === `src/${name}.mts` ? 'export function f(){}' : undefined),
    }
    assert.equal((await buildModules(input, [file])).status, 'failed')
    const result = await buildModules(input, [file], undefined, { local })
    assert.equal(result.status, 'passed')
    assert.equal(result.modules, 2)
    assert.deepEqual(Object.keys(input), [file])
    assert.equal((await buildModules(input, [file], undefined, { local, isolated: true })).status, 'failed')
  }
})
test('business parser names and negative mentions do not authorize sensitive files', () => {
  assert.equal(executionTier('src/credentialParser.ts'), 1)
  assert.equal(executionTier('src/secretFormatter.py'), 1)
  for (const f of [
    'credentials.ts',
    'secrets.json',
    'secret.pem.ts',
    'id_rsa',
    'src/secret.env',
    'secret.ts',
  ])
    assert.equal(executionTier(f), 3, f)
  assert.equal(executionPaths('修改 src/credentialParser.ts').blocked, false)
  const denied = executionPaths('修改 .env 和 id_rsa')
  assert(denied.blocked && denied.issues.some((i) => i.token.includes('.env')))
  assert(!executionPaths('不要改 .env，只改 src/parser.ts').blocked)
})
test('CLI metadata survives normalization without rendering arbitrary objects', () => {
  for (const message of [undefined, null, '  ', { private: 'hidden' }]) {
    const e = errorInfo({ message, code: 3, cliExited: true })
    assert.equal(e.message, '未知错误')
    assert.equal(e.code, 3)
    assert.equal(e.cliExited, true)
  }
  const original = Error('original')
  assert.equal(errorInfo(original), original)
})

import type { AgentRun, JobRecord, JobState, StepSpec } from '../contracts.mjs'
import { textAgent } from './drivers/shared/text.mts'
import { createReservation } from './engine/reservation.mts'
import { planningPrompt, schemaFor } from './planner.mts'
import { toolExchange } from './toolExchange.mts'

test('planning and repair use the priced schema and keep the observed candidate path across escalation', async () => {
  const task = {
    command: '更新工具提示',
    orchestration: {
      planning: {
        files: [],
        references: [],
        conversationExecution: true,
        engineering: true,
        team: { size: 1, mode: 'auto', roles: {} },
        proposeFiles: true,
      },
      recon: { candidatePaths: ['src/Editor.tsx', '.env'] },
      policy: { budgets: { maxCalls: 8 } },
      invocations: [],
    },
  } as unknown as JobRecord
  const schema = schemaFor(task.orchestration)
  const captured: object[] = []
  const member = textAgent({
    agentId: 'one',
    providerId: 'test',
    modelId: 'demo',
    displayName: 'demo',
    connection: { connectionId: 'local' },
    metered: false,
    invoke: async (input) => {
      assert.deepEqual(input.outputSchema, schema)
      assert(input.handoffPrompt)
      assert(input.handoffPrompt.includes(JSON.stringify(schema)))
      assert(input.handoffPrompt.includes('src/Editor.tsx'))
      assert(!input.handoffPrompt.includes('.env'))
      captured.push(input)
      return { rawResponse: '{}' }
    },
  })
  for (const kind of ['planner', 'plan_repair']) {
    if (kind === 'plan_repair')
      Object.assign(task.orchestration.planning, { repair: 'INVALID_PLAN', repairHint: 'plan.deliverable' })
    const prompt = planningPrompt(task)
    if (kind === 'plan_repair') assert.match(prompt, /plan\.deliverable/)
    await member.run({ kind, prompt, signal: new AbortController().signal, outputSchema: schema } as AgentRun)
  }
  assert.equal(captured.length, 2)
})
test('time and call exhaustion stop before any charge or member invocation', () => {
  const node = { id: 'work', writeScope: [], role: 'developer' } as unknown as StepSpec
  const reserve = createReservation({ participants: () => [] } as unknown as Parameters<
    typeof createReservation
  >[0])
  for (const [maxCalls, expected] of [
    [0, 'CALL_LIMIT'],
    [8, 'TIME_LIMIT'],
  ] as const) {
    const task = {
      orchestration: {
        status: 'running',
        plan: { nodes: [node] },
        selection: { candidates: ['one'] },
        attempts: [],
        policy: { budgets: { maxCalls, maxWallMs: 1000 } },
        startedAt: new Date(0).toISOString(),
        nodeStates: { work: { status: 'pending' } },
        invocations: [],
      },
    } as unknown as JobRecord
    const out = reserve(
      task,
      new Date(maxCalls ? 2000 : 0).toISOString(),
      {} as Parameters<typeof reserve>[2],
      node
    )
    assert.equal(out?.budgetReason, expected)
    assert.equal(task.orchestration.invocations.length, 0)
  }
})
test('a continued tool exchange updates the call count and warns about repeated searches', () => {
  const messages = [
    { role: 'user', content: 'task' },
    ...[1, 2].flatMap((i) => [
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: String(i), function: { name: 'list_files', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: String(i), content: '[]' },
    ]),
  ]
  const state = {
    planning: { conversationExecution: true, native: true },
    project: { files: ['a.ts'], baseline: { 'a.ts': 'old' } },
    functionHistory: { step: { key: 'key', messages } },
    invocations: [{ id: 'a' }, { id: 'b' }, { id: 'current' }],
    policy: { budgets: { maxCalls: 4 } },
  } as unknown as JobState
  const node = { id: 'step', writeScope: ['a.ts'] } as StepSpec
  const exchange = toolExchange(state, node, 'task', 'key', 'current')
  assert.match(exchange.messages[0].content, /2 次（含本轮）/)
  assert.match(exchange.messages[0].content, /最近两轮/)
  assert.equal(exchange.messages.length, messages.length)
  assert.equal(messages[0].content, 'task')
})

test('template names as literal UI copy never become source paths', () => {
  const name = 'credentialParser.ts'
  const copy = executionPaths('修改 credentialParser.ts 里的提示文案为「请先复制 .env.example」')
  assert.deepEqual(copy.modify, [name])
  assert.deepEqual(copy.references, [])
  assert.equal(copy.blocked, false)
  for (const cmd of [
    '参考 .env.example，只修改 credentialParser.ts',
    '修改 .env.example',
    '读取 .env.template',
    '修改提示文案为「复制 .env」',
    '修改提示为「请先复制 .env.example」后读取 .env.example',
  ]) {
    assert.equal(executionPaths(cmd).blocked, true, cmd)
  }
})
