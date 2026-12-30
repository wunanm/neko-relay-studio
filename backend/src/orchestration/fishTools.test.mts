import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { JobRecord } from '../contracts.mjs'
import { required } from '../required.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { quote, toolQuote } from './ledger.mts'
import { nativeKey } from './native.mts'
import { testFailure } from './repair.mts'
import { stateFixture, stepFixture } from './sparseFixture.mts'
import { fishTools, toolExchange, toolTurn } from './toolExchange.mts'

test('fish / replace stale reads only after a successful edit and never trim a pending multi-tool response', () => {
  const node = stepFixture({ id: 'n', writeScope: ['a.ts'] }),
    key = 'k',
    state = stateFixture({
      functionHistory: {
        n: { key } as {
          key: string
          messages?: { role: string; content?: string; tool_calls?: object[]; tool_call_id?: string }[]
        },
      },
    })
  const make = (id: string, name: string) => fn(id, name, { path: 'a.ts' })
  const answer = (id: string, data: unknown) => ({
    role: 'tool',
    tool_call_id: id,
    content: JSON.stringify(data),
  })
  const group = Array.from({ length: 6 }, (_, i) => make(`read${i}`, 'read_file'))
  state.functionHistory.n.messages = [
    { role: 'user', content: 'contract' },
    { role: 'assistant', tool_calls: [make('list', 'list_files'), make('read', 'read_file')] },
    answer('list', ['a.ts']),
    answer('read', { text: 'stale'.repeat(56) }),
    { role: 'assistant', tool_calls: [make('edit', 'replace')] },
    answer('edit', { error: 'NO_MATCH' }),
    { role: 'assistant', tool_calls: group },
    ...group.map((c) => answer(c.id, { text: 'current'.repeat(170) })),
  ]
  const messages = state.functionHistory.n.messages
  const before = toolExchange(state, stepFixture(node), 'work', key)
  assert.deepEqual(before.messages, messages)
  assert(!before.tools.some((t) => t.function.name === 'check_js'))
  messages[5] = answer('edit', { saved: 'a.ts', bytes: 22 })
  const after = toolExchange(state, stepFixture(node), 'work', key)
  assert.equal(after.messages.length, messages.length)
  const receipt = after.messages[3]
  assert('tool_call_id' in receipt)
  assert.equal(receipt.tool_call_id, 'read')
  assert(JSON.parse(after.messages[3].content).beforeEdit)
  assert.deepEqual(after.messages.slice(4), messages.slice(4))
  assert.match(required(messages[3].content, 'value'), /stale/)
  const repair = toolExchange(
    stateFixture({ ...state, nodeStates: { n: { repairRound: 1 } } }),
    stepFixture(node),
    'fix',
    key
  )
  assert(JSON.parse(repair.messages[3].content).truncated)
  assert.deepEqual(repair.messages.slice(-7), messages.slice(-7))
})

test('repair / keep complete approval and owner files, discard only closed conversation, preserve live pairs', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-fix-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = 'a.js',
    node = stepFixture({ id: 'n', writeScope: [file, 'huge.js'] }),
    old = 's'.repeat(29000)
  const source = 'let x=1;\n',
    key = 'k'
  const state = stateFixture({
    nodeStates: { n: { repairRound: 1 } },
    outputs: { n: { files: { [file]: source, 'huge.js': old, 'foreign.js': 'SECRET' } } },
    functionHistory: {
      n: {
        key,
        messages: [
          { role: 'user', content: old },
          { role: 'assistant', content: 'done' },
        ],
      },
    },
  })
  const prompt = 'full contract with test failure',
    budget = { maxCost: { amount: 0.05, currency: 'CNY' } }
  const normal = toolExchange(stateFixture({ ...state, nodeStates: {} }), stepFixture(node), prompt, key)
  assert(!normal.tools.some((t) => t.function.name === 'submit_replace'))
  assert(!toolQuote(JSON.stringify(normal), budget, 2))
  const exchange = toolExchange(state, stepFixture(node), prompt, key)
  assert.equal(exchange.messages.length, 1)
  assert(exchange.messages[0].content.includes(prompt))
  assert(exchange.messages[0].content.includes('let x=1'))
  assert(!exchange.messages[0].content.includes('SECRET'))
  assert(!toolExchange(state, stepFixture(node), prompt, 'new').messages[0].content.includes('let x=1'))
  assert.equal(state.functionHistory.n.messages[0].content, old)
  await writeFile(path.join(root, file), source)
  const req = {
    exchange,
    signal: new AbortController().signal,
    native: { workspacePath: root, onThread() {}, onEvent() {} },
    toolContext: { assigned: node.writeScope, policy: { includeOutputs: [], protectedPaths: [] } },
    quote: toolQuote(JSON.stringify(exchange), budget, 2),
  }
  assert(req.quote && req.quote.reservedMicros <= 50000)
  const editPaths = exchange.tools.filter((t) => ['replace', 'write_file'].includes(t.function.name))
  assert.equal(editPaths.length, 2)
  for (const t of editPaths)
    assert.deepEqual(Reflect.get(t.function.parameters.properties.path, 'enum'), node.writeScope)
  assert(!JSON.stringify(fishTools).includes('huge.js'))
  const bad = await toolTurn(
    async () => ({ toolCalls: [fn('out', 'replace', { path: 'true', before: '1', after: '7' })] }),
    req
  )
  assert(bad.continueTools)
  const reply = JSON.parse(required(bad.history?.at(-1), 'history').content)
  assert.equal(reply.error, 'WRITE_OUT_OF_SCOPE')
  assert.deepEqual(reply.allowedPaths, node.writeScope)
  assert.equal(await readFile(path.join(root, file), 'utf8'), source)
  const send = (path: string, before: string, ...more: ReturnType<typeof fn>[]) =>
    toolTurn(
      async () => ({ toolCalls: [fn('a', 'submit_replace', { path, before, after: '7' }), ...more] }),
      req
    )
  for (const result of [
    await send('foreign.js', '1'),
    await send(file, '3'),
    await send(file, '1', fn('b', 'list_files', {})),
  ]) {
    assert(result.continueTools)
    const pending = toolExchange(
      stateFixture({ ...state, functionHistory: { n: { key, messages: result.history } } }),
      stepFixture(node),
      prompt,
      key
    )
    assert.deepEqual(pending.messages, result.history)
    assert.equal(await readFile(path.join(root, file), 'utf8'), source)
  }
  const result = await send(file, '1')
  assert.equal(result.status, 'succeeded')
  assert(!result.continueTools)
  assert.equal(await readFile(path.join(root, file), 'utf8'), 'let x=7;\n')
  const next = toolExchange(
    stateFixture({ ...state, functionHistory: { n: { key, messages: result.history } } }),
    stepFixture(node),
    'second feedback',
    key
  )
  assert.equal(next.messages.length, 1)
  assert.match(next.messages[0].content, /second feedback/)
})

test('repair / short file labels must be unambiguous and complete', () => {
  const log = (title: string) => `not ok 1 - ${title}\n  ---\n  error: failure\n  ...\n`
  const items = ['foo/a.ts', 'bar/a.ts', 'other/n.ts']
  assert.deepEqual(testFailure(log('n.ts edge'), items).paths, ['other/n.ts'])
  assert.deepEqual(testFailure(log('a.ts edge'), items).paths, [])
  assert.deepEqual(testFailure(log('nn.ts edge'), items).paths, [])
  assert.deepEqual(testFailure(log('foo/a.ts edge'), items).paths, ['foo/a.ts'])
})

function fn(id: string, name: string, args: object) {
  return { id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
}

test('fish / changed upstream, account or plan cannot inherit previous tool results', () => {
  const node = stepFixture({ id: 'dev', dependsOn: ['input'], writeScope: ['x.js'] })
  const agent = {
    agentId: 'dsh',
    modelId: 'demo',
    connection: { connectionId: 'dsh-direct', configVersion: undefined, accountKey: 'demo' },
  }
  const initialS = {
      project: { nativeBase: { id: 'B0' } },
      planVersion: 1,
      plan: { nodes: [{ id: 'input', dependsOn: [] }] },
      outputs: { input: { files: { 'a.js': 'original' } } },
    },
    s: typeof initialS & { functionHistory?: Record<string, object> } = initialS
  s.functionHistory = {
    dev: { key: nativeKey(stateFixture(s), node, agent), messages: [{ role: 'tool', content: 'old' }] },
  }
  const role = () =>
    toolExchange(stateFixture(s), stepFixture(node), 'new', nativeKey(stateFixture(s), node, agent))
      .messages[0].role
  assert.equal(role(), 'tool')
  s.planVersion = 2
  assert.equal(role(), 'user')
  s.planVersion = 1
  agent.connection.accountKey = 'other'
  assert.equal(role(), 'user')
  agent.connection.accountKey = 'demo'
  s.outputs.input.files['a.js'] = 'updated'
  assert.equal(role(), 'user')
})

test('fish / native tool messages and separate reservations survive task reload', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-fish-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await writeFile(path.join(root, 'answer.js'), 'export const value=1;\n')
  await writeFile(
    path.join(root, 'answer.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import {value} from './answer.js';test('answer.js',()=>assert.equal(value,42));"
  )
  const connection = { connectionId: 'dsh-direct', accountKey: 'local-fixture', configVersion: 1 }
  const allowedKinds = ['unknown_quota'],
    seen: { role: string; content: string; tool_call_id?: string }[][] = []
  const direct = {
    modelId: 'demo',
    async invoke({
      messages,
      tools,
      onRequestId,
    }: {
      messages: { role: string; content: string; tool_call_id?: string }[]
      tools: unknown
      onRequestId: (arg1: string) => void
    }) {
      onRequestId(`req-${seen.length}`)
      if (!tools)
        return {
          rawResponse: JSON.stringify({
            strategy: 'team',
            deliverable: 'project',
            taskType: 'integration',
            difficulty: 'medium',
            why: '修改数值',
            acceptance: ['返回42'],
            steps: [{ slot: 1, duty: 'developer', files: ['answer.js'], goal: '修复', after: [] }],
          }),
          receipt: 'plan',
          usage: { input: 100, output: 50 },
        }
      seen.push(messages)
      const rounds = [
        [fn('read', 'read_file', { path: 'answer.js' }), fn('test1', 'run_test', {})],
        [
          fn('fix', 'replace', { path: 'answer.js', before: '=1', after: '=42' }),
          fn('test2', 'run_test', {}),
        ],
        undefined,
      ]
      return {
        toolCalls: rounds[seen.length - 1],
        rawResponse: seen.length === 3 ? '完成' : null,
        usage: { input: 1000 * seen.length, output: 20, cached: 12 },
        receipt: `fish-${seen.length}`,
      }
    },
  }
  const planner = {
    agentId: 'lead',
    modelId: 'fixture',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run({ kind }: { kind: string }) {
      if (kind === 'planner')
        return {
          status: 'succeeded',
          summary: JSON.stringify({
            strategy: 'team',
            deliverable: 'project',
            taskType: 'integration',
            difficulty: 'medium',
            why: '修改数值',
            acceptance: ['返回42'],
            steps: [
              { slot: 1, duty: 'developer', files: ['answer.js'], goal: '修复', after: [] },
              { slot: 2, duty: 'integrator', files: ['main.js'], goal: '集成', after: [1] },
            ],
          }),
        }
      return {
        status: 'succeeded',
        summary: JSON.stringify({
          tool: 'write',
          path: 'main.js',
          content: "export {value} from './answer.js';",
          done: true,
        }),
      }
    },
  }
  const { request, desktopProject, restart, input } = await fixture(
    t,
    {
      accounts: [{ ...connection, providerId: 'bailian' }],
      allowedKinds,
      direct,
      verifyGrant: () => ({ authorized: true }),
    },
    { localAgents: [planner] }
  )
  const { task } = await request(
    tasks,
    {
      ...input,
      workspacePath: root,
      mode: 'smart',
      planning: { engineering: true, native: true, proposeFiles: true, test: 'answer.test.mjs' },
      automation: { maxReworks: 1, autoDeliver: false },
      selection: { candidates: ['dsh', 'lead'] },
      team: {
        mode: 'fixed',
        size: 2,
        parallelism: 1,
        roles: { dsh: 'developer', lead: 'integrator' },
        alternates: [],
      },
      budgets: { maxCalls: 8, maxCost: { amount: 1, currency: 'CNY' } },
      unknownResources: { grantsAllowed: true, allowedKinds },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const proposal = await waitFor(request, route, 'awaiting_approval')
  await request(`${route}/grants`, {
    expectedUpdatedAt: proposal.updatedAt,
    idempotencyKey: 'grant',
    kind: 'unknown_quota',
    providerId: 'bailian',
    connection,
    resourceKeys: ['demo'],
    limits: { maxCalls: 8, maxWallMs: 90000 },
    expiresAt: new Date(Date.now() + 90000).toISOString(),
    reason: 'fixture',
  })
  const plan = await waitFor(request, route, 'awaiting_approval')
  await desktopProject({
    id: task.id,
    action: 'approval',
    body: {
      gate: 'plan',
      decision: 'approve',
      expectedUpdatedAt: plan.updatedAt,
      planHash: plan.orchestration.planHash,
      planVersion: 1,
      idempotencyKey: 'approved',
    },
  })
  const ready = await waitFor(request, route, 'awaiting_merge_approval', 30000)
  assert.equal(ready.orchestration.functionHistory, undefined)
  assert.ok((await request(tasks)).tasks.every((t: JobRecord) => !t.orchestration?.functionHistory))
  assert.equal(seen.length, 3)
  assert.deepEqual(
    seen[2].filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
    ['read', 'test1', 'fix', 'test2']
  )
  assert.equal(JSON.parse(required(seen[1].at(-1), 'at').content).passed, false)
  assert.equal(JSON.parse(required(seen[2].at(-1), 'at').content).passed, true)
  assert.match(ready.orchestration.documents['answer.js'], /=42/)
  assert.match(await readFile(path.join(root, 'answer.js'), 'utf8'), /=1/)
  await restart()
  const ledger = (await request(`${route}/ledger`)).ledger.filter((e: { receipt?: string }) =>
    e.receipt?.startsWith('fish-')
  )
  assert.deepEqual(
    ledger.map((e: { inputTokens: number }) => e.inputTokens),
    [1000, 2000, 3000]
  )
  assert.ok(
    ledger.every(
      (e: { estimatedCny: number; reservedCny: number; billedCny: unknown }) =>
        e.estimatedCny > 0 && e.reservedCny > 0 && e.billedCny == null
    )
  )
})

test('fish / invalid tool input, protected paths, unauthorized writes, budget and uncertain outcome', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-fish-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(path.join(root, '.env'), 'PRIVATE_VALUE')
  const exchange = { messages: [{ role: 'user', content: 'demo' }], tools: fishTools }
  const request = {
    exchange,
    signal: new AbortController().signal,
    native: { workspacePath: root, onThread() {}, onEvent() {} },
    toolContext: { assigned: ['a.js'], policy: { includeOutputs: [], protectedPaths: [] } },
    quote: quote(JSON.stringify(exchange), { maxCost: { amount: 1, currency: 'CNY' } }),
  }
  const result = await toolTurn(
    async () => ({
      toolCalls: [
        fn('a', 'read_file', { path: '.env' }),
        fn('b', 'read_file', { path: '../a.js' }),
        fn('c', 'write_file', { path: 'other.js', content: 'bad' }),
        fn('d', 'run_test', { cmd: 'not allowed' }),
      ],
    }),
    request
  )
  assert.equal(
    required(result.history, 'result.history').filter((m) => m.role === 'tool' && JSON.parse(m.content).error)
      .length,
    4
  )
  assert.doesNotMatch(JSON.stringify(result.history), /PRIVATE_VALUE/)
  await assert.rejects(readFile(path.join(root, 'other.js')), { code: 'ENOENT' })
  let calls = 0
  const lost = async () => {
    calls++
    throw Error('disconnected')
  }
  assert.equal((await toolTurn(lost, { ...request, quote: null })).status, 'not_started')
  assert.equal((await toolTurn(lost, request)).status, 'unknown')
  assert.equal(calls, 1)
})

test('generated tests stay on the host and approved small dependencies reach a new JS leaf', () => {
  const node = { id: 'a', writeScope: ['result.mjs'], dependsOn: [] }
  const project = {
    references: ['lib.js'],
    baseline: { 'result.mjs': null },
    source: { 'lib.js': 'EXAMPLE_LIBRARY', 'other.js': 'PRIVATE_FILE' },
    suite: { cases: [{ kind: 'call', file: 'result.mjs' }] },
  }
  const turn = () => toolExchange(stateFixture({ project }), stepFixture(node), 'implement', 'key')
  assert.ok(!turn().tools.some((t) => t.function.name === 'run_test'))
  assert.match(turn().messages[0].content, /EXAMPLE_LIBRARY/)
  assert.doesNotMatch(turn().messages[0].content, /PRIVATE_FILE/)
  project.source['lib.js'] = 'EXAMPLE_LIBRARY'.repeat(2000)
  assert.doesNotMatch(turn().messages[0].content, /EXAMPLE_LIBRARY/)
  Reflect.deleteProperty(project, 'suite')
  assert.ok(turn().tools.some((t) => t.function.name === 'run_test'))
})

test('fish / explicit single-file submission ends the tool loop but keeps feedback and scope checks', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-submit-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = 'src/a.js',
    node = { id: 'leaf', writeScope: [file], dependsOn: [] }
  const project = {
    references: ['ref.js'],
    source: { 'ref.js': 'REFERENCE' },
    baseline: { [file]: null },
    live: {},
    suite: { cases: [{ kind: 'browser' }] },
  }
  const exchange = toolExchange(stateFixture({ project }), stepFixture(node), 'build', 'k')
  assert.match(exchange.messages[0].content, /REFERENCE/)
  const request = {
    exchange,
    signal: new AbortController().signal,
    native: { workspacePath: root, onThread() {}, onEvent() {} },
    toolContext: { assigned: [file], policy: { includeOutputs: [], protectedPaths: [] } },
    quote: quote(JSON.stringify(exchange), { maxCost: { amount: 1, currency: 'CNY' } }),
  }
  const send = (path: string, content: string, ...more: ReturnType<typeof fn>[]) =>
    toolTurn(async () => ({ toolCalls: [fn('1', 'submit_file', { path, content }), ...more] }), request)
  for (const result of [
    await send('other.js', 'a'),
    await send(file, ' '),
    await send(file, 'x', fn('2', 'list_files', {})),
  ])
    assert.equal(result.continueTools, true)
  await assert.rejects(readFile(path.join(root, file)), { code: 'ENOENT' })
  const result = await send(file, 'export const n=3;')
  assert.equal(result.status, 'succeeded')
  assert.ok(!result.continueTools)
  assert.equal(await readFile(path.join(root, file), 'utf8'), 'export const n=3;')
  const follow = toolExchange(
    stateFixture({ project, functionHistory: { leaf: { key: 'k', messages: result.history } } }),
    stepFixture(node),
    'feedback',
    'k'
  )
  assert.match(required(follow.messages.at(-1), 'at').content, /feedback/)
  for (const p of [
    { ...project, baseline: { [file]: 'hash' } },
    { ...project, suite: null },
  ])
    assert(
      !toolExchange(stateFixture({ project: p }), stepFixture(node), 'build', 'k').tools.some(
        (t) => t.function.name === 'submit_file'
      )
    )
})

test('fish / bounded edge insertions retain the source, BOM and CRLF, with scope enforced', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-edges-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = 'mod.ts',
    src = '\uFEFFexport const x=1;\r\n'
  await writeFile(path.join(root, file), src)
  const exchange = toolExchange(
    stateFixture({ project: { baseline: { [file]: 'hash' } } }),
    stepFixture({ writeScope: [file] }),
    'task',
    'step'
  )
  const request = {
    exchange,
    signal: new AbortController().signal,
    native: { workspacePath: root, onThread() {}, onEvent() {} },
    toolContext: { assigned: [file], policy: { includeOutputs: [], protectedPaths: [] } },
    quote: quote(JSON.stringify(exchange), { maxCost: { amount: 1, currency: 'CNY' } }),
  }
  const edit = (id: string, position: string, content: string, p = file) =>
    fn(id, 'insert_edge', { path: p, position, content })
  const response = await toolTurn(
    async () => ({
      toolCalls: [
        edit('a', 'start', '// notice\n'),
        edit('b', 'end', '// done\n'),
        edit('c', 'middle', 'bad'),
        edit('d', 'end', 'bad', 'other.ts'),
        edit('e', 'end', '\0'),
        edit('f', 'start', 'x'.repeat(256 * 1024)),
        fn('g', 'read_file', { path: file }),
      ],
    }),
    request
  )
  const results = required(response.history, 'response.history')
    .filter((m) => m.role === 'tool')
    .map((m) => JSON.parse(m.content))
  assert.deepEqual(
    results.slice(0, 2).map((r) => r.position),
    ['start', 'end']
  )
  assert(results.slice(2, 6).every((r) => r.error))
  assert.equal(results[6].totalLines, 4)
  assert.equal(
    await readFile(path.join(root, file), 'utf8'),
    '\uFEFF// notice\r\nexport const x=1;\r\n// done\r\n'
  )
  await assert.rejects(readFile(path.join(root, 'other.ts')), { code: 'ENOENT' })
})
