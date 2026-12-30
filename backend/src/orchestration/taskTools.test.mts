import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createMcpManager } from '../mcpManager.mts'
import { required } from '../required.mts'
import { tcpPort } from '../tcpPort.mts'
import { createCatTeam } from './drivers/antigravity/agent.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { quote } from './ledger.mts'
import { planningPool } from './scheduler.mts'
import { stateFixture, stepFixture } from './sparseFixture.mts'
import { toolExchange, toolTurn } from './toolExchange.mts'

async function setup(t: import('node:test').TestContext, read = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-tools-'))
  const keys = new Set<string>()
  const manager = createMcpManager(path.join(root, 'test'), { readTools: keys })
  const sent: { name: string; arguments: { value: string } }[] = []
  const peer = createServer(async (req, res) => {
    let text = ''
    for await (const b of req) text += b
    const { id, method, params } = JSON.parse(text)
    if (!id) return res.writeHead(202).end()
    const reply = (result: unknown) =>
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize')
      return reply({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'local', version: '1' },
      })
    if (method === 'tools/list')
      return reply({ tools: [{ name: 'lookup', inputSchema: { type: 'object', required: ['value'] } }] })
    sent.push(params)
    reply({ content: [{ type: 'text', text: params.arguments.value.repeat(2500) }] })
  })
  peer.listen(0, '127.0.0.1')
  await once(peer, 'listening')
  t.after(async () => {
    await manager.close()
    peer.close()
    peer.closeAllConnections()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const added = await manager.manage({
    op: 'add',
    name: 'local',
    url: `http://127.0.0.1:${tcpPort(peer)}/mcp`,
  })
  assert('servers' in added)
  const [s] = added.servers
  const connected = await manager.manage({ op: 'connect', id: s.id })
  assert('servers' in connected)
  const [c] = connected.servers
  assert(c.manifest && c.connection)
  const selection = {
    id: s.id,
    connection: c.connection,
    tool: 'lookup',
    hash: c.manifest.hash,
    args: { value: 'A' },
  }
  await assert.rejects(manager.bindTask(selection))
  if (read) keys.add(`${selection.hash}:lookup`)
  await manager.manage({ ...selection, op: 'grant' })
  return { root, manager, selection, sent, url: `http://127.0.0.1:${tcpPort(peer)}/mcp` }
}

test('MCP / task consent is bound to the live grant and one exact call, no relay of model arguments', async (t) => {
  const { manager, selection, sent } = await setup(t)
  await assert.rejects(manager.bindTask({ ...selection, hash: 'different' }))
  await assert.rejects(manager.bindTask({ ...selection, args: {} }))
  const old = await manager.bindTask(selection)
  await manager.manage({ ...selection, op: 'revoke' })
  await manager.manage({ ...selection, op: 'grant' })
  await assert.rejects(manager.verifyTask(old))
  const binding = await manager.bindTask(selection)
  selection.args.value = 'B'
  const signal = new AbortController().signal
  const invoke = () => manager.callTask(binding, 'task', 'inv', signal)
  const result = await invoke()
  assert.equal(result.text, 'A'.repeat(2000))
  assert(result.truncated)
  await assert.rejects(invoke)
  assert.deepEqual(sent, [{ name: 'lookup', arguments: { value: 'A' } }])
  const listed = await manager.manage({ op: 'list' })
  assert('history' in listed)
  const [entry] = listed.history
  assert('invocationId' in entry && 'taskId' in entry)
  assert.equal(entry.invocationId, 'inv')
  assert.equal(entry.taskId, 'task')
  assert(!('args' in entry))
  await manager.manage({ ...selection, op: 'disable' })
  await assert.rejects(manager.verifyTask(binding))
})

test('native / parameter-free MCP and in-memory build use the same restricted function path', async (t) => {
  const { manager, selection, root, sent } = await setup(t)
  const binding = await manager.bindTask(selection)
  const node = stepFixture({ writeScope: ['index.ts'], id: 'node' }),
    signal = new AbortController().signal
  const exchange = toolExchange(
    stateFixture({ planning: { mcp: binding } }),
    stepFixture(node),
    'build',
    'key'
  )
  assert(
    !toolExchange(stateFixture({}), stepFixture(node), 'build', 'key').tools.some(
      (t) => t.function.name === 'mcp_call'
    )
  )
  const events: { kind: string; status: string }[] = []
  const turn = (name: string, args = {}) =>
    toolTurn(
      async () => ({
        toolCalls: [{ id: 'c', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      }),
      {
        native: {
          workspacePath: root,
          onThread() {},
          onEvent: (e: object) => {
            if ('kind' in e && typeof e.kind === 'string' && 'status' in e && typeof e.status === 'string')
              events.push({ kind: e.kind, status: e.status })
          },
        },
        signal,
        exchange,
        toolContext: {
          assigned: node.writeScope,
          buildInputs: node.writeScope,
          policy: { includeOutputs: [], protectedPaths: [] },
          toolName: 'lookup',
          invokeMcp: () => manager.callTask(binding, 'task', 'inv', signal),
        },
        quote: quote(JSON.stringify(exchange), { maxCost: { currency: 'CNY', amount: 1 } }),
      }
    )
  assert.equal((await turn('mcp_call', { value: 'unapproved' })).reason, 'MCP_CALL_FAILED')
  assert.equal(sent.length, 0)
  const tool = async (...args: Parameters<typeof turn>) =>
    JSON.parse(required(required((await turn(...args)).history, 'value').at(-1), 'at').content)
  assert.equal((await tool('mcp_call')).passed, true)
  assert.equal((await turn('mcp_call')).reason, 'MCP_CALL_FAILED')
  assert.equal(sent.length, 1)
  await writeFile(path.join(root, 'index.ts'), 'export const n:number=1;')
  assert.equal((await tool('build')).passed, true)
  assert((await tool('build', { cmd: 'unapproved' })).error)
  await writeFile(path.join(root, 'index.ts'), 'import "./not-approved";')
  assert.equal((await tool('build')).passed, false)
  assert(!(await readdir(root)).includes('out'))
  for (const kind of ['build', 'mcp']) assert(events.some((e) => e.kind === kind && e.status === 'completed'))
})
test('native / fixed team rechecks uncertain read-only health, never retries an exhausted, cancelled or login-blocked member', async () => {
  const team = { mode: 'fixed', members: ['one'] }
  const state = stateFixture({ planning: { native: true, team }, selection: { candidates: ['one'] } })
  for (const [reason, aborted, expected] of [
    ['CODEX_NOT_READY', false, 2],
    ['RESOURCE_CHECK_FAILED', false, 2],
    ['QUOTA_EXHAUSTED', false, 1],
    ['NEKO_LOGIN_REQUIRED', false, 1],
    ['NEKO_QUOTA_UNKNOWN', true, 1],
    ['EXTERNAL_OUTCOME_UNKNOWN', false, 1],
  ] as const) {
    const probes: unknown[] = []
    const [result] = await planningPool(
      state,
      [
        {
          agentId: 'one',
          async preparePlanning(recheck: boolean) {
            probes.push(recheck)
            if (recheck) return { status: 'available', remaining: 21 }
            if (reason === 'RESOURCE_CHECK_FAILED') throw Error()
            return { status: 'unavailable', reason }
          },
          run() {
            assert.fail()
          },
        },
      ],
      aborted ? AbortSignal.abort() : new AbortController().signal
    )
    assert.deepEqual(probes, expected === 2 ? [false, true] : [false])
    assert.equal(result.health?.status, expected === 2 ? 'available' : 'unavailable')
    assert.equal(
      'probeFailure' in result ? result.probeFailure : undefined,
      expected === 2 ? reason : undefined
    )
  }
})

test('native / shared cat quota retries one unknown reading without caching it for a minute', async () => {
  let reads = 0
  const { members } = createCatTeam({
    detect: async () => ({ neko: true }),
    models: async () => members.map((m) => ({ id: m.agentId })),
    quota: async () => ({
      text: ++reads === 1 ? '' : 'Gemini Models\tWeekly\t33%\tsoon\nGemini Models\tFive Hour\t90%\tsoon',
    }),
  })
  const ids = members.map((a) => a.agentId)
  const state = stateFixture({
    planning: { native: true, team: { mode: 'fixed', members: ids } },
    selection: { candidates: ids },
  })
  const pool = await planningPool(state, members)
  assert.equal(reads, 2)
  assert(
    pool.every(
      (a) => a.health?.remaining === 33 && 'probeFailure' in a && a.probeFailure === 'NEKO_QUOTA_UNKNOWN'
    )
  )
  await members[0].prepare()
  assert.equal(reads, 2)
})

test('MCP / host-pinned read queries are bounded, deduplicated and revocable', async (t) => {
  const { manager, selection, sent } = await setup(t, true)
  const binding = await manager.bindTask({
    ...selection,
    queries: ['a', 'b', 'c'].map((value) => ({ value })),
  })
  const signal = AbortSignal.timeout(5000)
  const read = (i: number) => manager.callTask(binding, 'task', `inv-${i}`, signal, i)
  for (const i of [1, 2, 3, 2]) assert.equal((await read(i)).text[0], 'abc'[i - 1])
  assert.equal(sent.length, 3)
  await assert.rejects(read(4))
  await assert.rejects(manager.verifyTask({ ...binding, until: 0 }))
  await manager.manage({ ...selection, op: 'revoke' })
  await assert.rejects(read(1))
  assert.equal(sent.length, 3)
})

test('原生任务连续三次只读查询，重复编号、越界和账本重开', async (t) => {
  const { root, url, selection, sent } = await setup(t, true)
  const key = `${selection.hash}:lookup`
  const project = await mkdtemp(path.join(root, 'source-'))
  await writeFile(path.join(project, 'index.mjs'), 'export const n=0')
  await writeFile(
    path.join(project, 'run.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import {n} from './index.mjs';test('index.mjs',()=>assert.equal(n,42));"
  )
  let error: unknown
  const agent = {
    agentId: 'dsh',
    modelId: 'sim',
    health: { status: 'available' },
    functionCalling: true,
    capabilities: { tags: ['text'] },
    async run() {
      return {
        status: 'succeeded',
        summary: JSON.stringify({
          strategy: 'team',
          deliverable: 'project',
          taskType: 'integration',
          difficulty: 'medium',
          why: '修复数值',
          acceptance: ['返回42'],
          steps: [{ slot: 1, duty: 'developer', files: ['index.mjs'], goal: '修复数值', after: [] }],
        }),
      }
    },
    async runNative({
      native,
      toolContext,
    }: {
      native: { workspacePath: string }
      toolContext: { invokeMcp: (index: number) => Promise<{ passed: boolean; text: string }> }
    }) {
      try {
        await assert.rejects(toolContext.invokeMcp(4))
        for (const index of [1, 2, 3, 1]) {
          const result = await toolContext.invokeMcp(index)
          assert.equal(result.passed, true)
          assert.equal(result.text[0], 'abc'[index - 1])
        }
        await writeFile(path.join(native.workspacePath, 'index.mjs'), 'export const n=42')
        return { status: 'succeeded', summary: 'candidate' }
      } catch (e) {
        error = e
        return { status: 'failed', reason: 'TEST_ERROR' }
      }
    },
  }
  const { request, input, desktopProject, restart } = await fixture(
    t,
    null,
    { localAgents: [agent] },
    { NEKO_MCP_READ_TOOLS: key, NEKO_MCP_FREE_TOOLS: key }
  )
  const {
    servers: [added],
  } = await request('mcp', { op: 'add', name: 'local', url })
  const {
    servers: [linked],
  } = await request('mcp', { op: 'connect', id: added.id })
  const query = { ...selection, id: added.id, connection: linked.connection }
  await request('mcp', { ...query, op: 'grant' })
  const mcp = {
    ...query,
    queries: ['a', 'b', 'c'].map((value) => ({ value })),
    grant: 'forged',
    until: Date.now() + 86400000,
  }
  const { task } = await request(
    tasks,
    {
      ...input,
      workspacePath: project,
      mode: 'smart',
      planning: { engineering: true, native: true, proposeFiles: true, test: 'run.test.mjs', mcp },
      selection: { candidates: ['dsh'] },
      team: { mode: 'fixed', roles: { dsh: 'developer' }, size: 1, parallelism: 1, alternates: [] },
      automation: { maxReworks: 2, autoDeliver: false },
      budgets: { maxCalls: 6 },
    },
    201
  )
  const id = task.id,
    route = `${tasks}/${id}`
  const plan = await waitFor(request, route, 'awaiting_approval', 20000)
  assert.ok(plan.orchestration.planning.mcp.until <= Date.now() + 900000)
  await desktopProject({
    action: 'approval',
    id,
    body: {
      expectedUpdatedAt: plan.updatedAt,
      idempotencyKey: 'plan',
      decision: 'approve',
      gate: 'plan',
      planVersion: plan.orchestration.planVersion,
      planHash: plan.orchestration.planHash,
    },
  })
  try {
    await waitFor(request, route, 'awaiting_merge_approval', 20000)
  } catch (cause) {
    throw error ?? cause
  }
  if (error) throw error
  await restart()
  const ledger = (await request(`${route}/ledger`)).ledger
  assert.equal(ledger.length, 5)
  assert.deepEqual(
    ledger
      .slice(2)
      .map((row: { kind: string; billedCny: unknown; parentId: string }) => [
        row.kind,
        row.billedCny,
        row.parentId,
      ]),
    Array(3).fill(['tool', 0, ledger[1].invocationId])
  )
  assert.deepEqual(
    sent.map((r) => r.arguments.value),
    ['a', 'b', 'c']
  )
})
