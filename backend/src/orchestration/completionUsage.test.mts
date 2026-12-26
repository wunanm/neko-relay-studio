import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createOrchestrationApi } from './api.mjs'
import { createApiStore } from './apiStore.mjs'
import { bailianResources } from './drivers/bailian/account.mjs'
import { createAgent } from './drivers/bailian/agent.mjs'
import { CompletionLimitError, CompletionResponseError, completion } from './drivers/shared/completion.mjs'

const usage = { prompt_tokens: 311, completion_tokens: 1024, total_tokens: 1335 }
const measured = { input: 311, output: 1024, reportedTotal: 1335 }
const signal = new AbortController().signal

test('Bailian relay records truncated JSON usage once, never forwarding a partial answer or tool call', async (t) => {
  const wire: { stream?: boolean; max_tokens?: number; tools?: unknown[] }[] = []
  let nextTurns = 0
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    assert.equal(typeof init.body, 'string')
    wire.push(JSON.parse(String(init.body)))
    return Response.json({
      id: 'test-receipt',
      choices: [
        {
          finish_reason: 'length',
          message: {
            content: 'partial-output',
            tool_calls: [
              {
                type: 'function',
                function: {
                  name: 'submit_relay',
                  arguments: JSON.stringify({
                    action: 'next',
                    text: 'partial-tool',
                    to: 'codex',
                    question: 'check',
                    options: [],
                  }),
                },
              },
            ],
          },
        },
      ],
      usage,
    })
  })
  const resources = await bailianResources({ BAILIAN_API_KEY: 'offline-dummy' })
  assert(resources)
  const agent = createAgent(resources.accounts[0], resources.direct)
  assert(agent)
  const store = createApiStore(':memory:')
  const api = createOrchestrationApi({
    dataFile: ':memory:',
    store,
    env: {},
    broadcast() {},
    localAgents: [
      agent,
      {
        agentId: 'codex',
        modelId: 'offline',
        async run() {
          nextTurns++
          return { status: 'failed' }
        },
      },
    ],
  })
  t.after(() => api.close())
  const path = '/api/orchestration/channels'
  const {
    body: { people },
  } = await api.handle('GET', path)
  assert(Array.isArray(people))
  const members = ['dsh', 'codex'].map((id) => ({
    id,
    key: people.find((person) => person.id === id).defaultKey,
  }))
  const {
    body: { channel },
  } = await api.handle('POST', path, { action: 'create', title: 'offline', kind: 'group', members })
  assert(channel && typeof channel === 'object' && 'id' in channel && 'revision' in channel)
  const reply = await api.handle('POST', `${path}/${channel.id}/room`, {
    key: randomUUID(),
    message: 'offline',
    target: 'dsh',
    optionKey: members[0].key,
    revision: channel.revision,
    relay: { members, limit: 3 },
  })
  assert.equal(reply.status, 200)
  const { receipts, messages } = reply.body
  assert(Array.isArray(receipts) && Array.isArray(messages))
  assert.equal(wire.length, 1)
  assert.equal(wire[0].stream, undefined)
  assert.equal(wire[0].max_tokens, undefined)
  assert.equal(wire[0].tools?.length, 1)
  assert.equal(nextTurns, 0)
  assert.equal(receipts.length, 1)
  const { phase, outcome, input, output, reportedTotal } = receipts[0]
  assert.deepEqual(
    { phase, outcome, input, output, reportedTotal },
    { phase: 'usage_recorded', outcome: 'failed', ...measured }
  )
  assert.equal(messages.at(-1)?.relay?.kind, 'failed')
  assert.match(messages.at(-1)?.text, /输出上限/)
  assert.doesNotMatch(JSON.stringify(reply.body), /partial-output|partial-tool|test-receipt|requestSha256/)
  store.commit(null, null, (db) => {
    const row = db.prepare('SELECT snapshot FROM core_ledger').get()
    assert(row && typeof row.snapshot === 'string')
    const diagnostic = JSON.parse(row.snapshot).completion
    assert.deepEqual(diagnostic, {
      wire: 'json',
      http: 200,
      finish: 'length',
      usage: 'valid',
      cause: 'output_limit',
      requestSha256: createHash('sha256').update('test-receipt').digest('hex'),
    })
    return undefined
  })
})

test('An unquoted provider limit retains the receipt without signalling a retryable cap', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      id: 'test-receipt',
      usage,
      choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
    })
  )
  const resources = await bailianResources({ BAILIAN_API_KEY: 'offline-dummy' })
  assert(resources)
  const agent = createAgent(resources.accounts[0], resources.direct)
  assert(agent)
  const reply = await agent.run({ prompt: 'offline', signal, bindAccount: () => true })
  assert.deepEqual(reply, {
    status: 'failed',
    reason: 'PROVIDER_OUTPUT_LIMIT',
    usage: measured,
    receipt: 'test-receipt',
  })
  assert.equal(mock.mock.callCount(), 1)
})

test('Bailian truncation preserves the receipt, ignores invalid counts and exposes no partial output', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      id: 'receipt',
      usage: { ...usage, prompt_tokens: -1 },
      choices: [{ finish_reason: 'length', message: { content: 'partial' } }],
    })
  )
  const reply = await completion(
    'https://example.invalid',
    '',
    'offline',
    { signal, maxOutputTokens: 1024 },
    '百炼'
  )
  assert.deepEqual(reply, { rawResponse: '', truncated: true, usage: undefined, receipt: 'receipt' })
  assert.equal(mock.mock.callCount(), 1)
})

test('Bailian SSE reads usage on or after finish_reason=length and keeps the failure terminal', async (t) => {
  const frame = (value: object) => `data: ${JSON.stringify(value)}\r\n\r\n`
  for (const separate of [false, true]) {
    const rows = [
      frame({ id: 'receipt', choices: [{ delta: { content: 'preview' } }] }),
      frame({
        choices: [{ finish_reason: 'length', delta: { content: 'hidden' } }],
        ...(!separate && { usage }),
      }),
      ...(separate ? [frame({ choices: [], usage })] : []),
      'data: [DONE]\n\n',
    ]
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const row of rows) controller.enqueue(new TextEncoder().encode(row))
              controller.close()
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } }
        )
    )
    const parts: string[] = []
    const invoke = () =>
      completion(
        'https://example.invalid',
        '',
        'offline',
        { signal, onDelta: (e) => parts.push(e.textDelta) },
        '百炼'
      )
    await assert.rejects(invoke(), (error) => {
      assert(error instanceof CompletionLimitError)
      assert.equal(error.receipt, 'receipt')
      assert.deepEqual(error.usage, measured)
      assert.doesNotMatch(JSON.stringify(error), /preview|hidden/)
      return true
    })
    assert.deepEqual(parts, ['preview'])
    assert.equal(mock.mock.callCount(), 1)
    mock.mock.restore()
  }
})

test('Completion telemetry distinguishes wire failures without persisting provider text or raw IDs', async (t) => {
  const headers = { 'x-request-id': 'private-header-id' }
  const resources = await bailianResources({ BAILIAN_API_KEY: 'offline-dummy' })
  assert(resources)
  const agent = createAgent(resources.accounts[0], resources.direct)
  assert(agent)
  const cases = [
    {
      response: () =>
        Response.json({ id: 'private-body-id', usage, error: { message: 'private-details' } }, { headers }),
      finish: 'absent',
      cause: 'provider_error',
      counts: 'valid',
    },
    {
      response: () =>
        Response.json(
          { usage, choices: [{ finish_reason: 'tool_calls', message: { content: 'private-reply' } }] },
          { headers }
        ),
      finish: 'tool_calls',
      cause: 'missing_tools',
      counts: 'valid',
    },
    {
      response: () =>
        Response.json(
          {
            usage: { ...usage, prompt_tokens: -1 },
            choices: [{ finish_reason: 'private-new-tag', message: { content: 'private-reply' } }],
          },
          { headers }
        ),
      finish: 'other',
      cause: 'incomplete',
      counts: 'invalid',
    },
    {
      response: () =>
        Response.json(
          { choices: [{ finish_reason: 'content_filter', message: { content: 'private-reply' } }] },
          { headers }
        ),
      finish: 'content_filter',
      cause: 'filtered',
      counts: 'missing',
    },
    {
      response: () => new Response('private-malformed', { headers }),
      finish: 'absent',
      cause: 'invalid_json',
      counts: 'missing',
    },
    {
      response: () => new Response('private-throttled', { status: 429, headers }),
      finish: 'absent',
      cause: 'http',
      counts: 'missing',
    },
  ]
  for (const { response, finish, cause, counts } of cases) {
    const mock = t.mock.method(globalThis, 'fetch', async () => response())
    const result = await agent.run({
      kind: 'consultation',
      prompt: 'private-question',
      signal,
      bindAccount: () => true,
    })
    assert.equal(result.status, 'unknown')
    assert.equal(mock.mock.callCount(), 1)
    const trace = result.completion?.record()
    assert.deepEqual(trace, {
      wire: 'json',
      http: cause === 'http' ? 429 : 200,
      finish,
      usage: counts,
      cause,
      requestSha256: createHash('sha256').update('private-header-id').digest('hex'),
    })
    assert.deepEqual(result.usage, counts === 'valid' ? measured : undefined)
    assert.doesNotMatch(JSON.stringify(trace), /private-/)
    mock.mock.restore()
  }
})

test('Missing receipt data and a lost request are distinct without inferring zero costs or retrying', async (t) => {
  const resources = await bailianResources({ BAILIAN_API_KEY: 'offline-dummy' })
  assert(resources)
  const agent = createAgent(resources.accounts[0], resources.direct)
  assert(agent)
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('private-transport')
  })
  const run = () =>
    agent.run({ kind: 'consultation', tools: [{}], prompt: 'offline', signal, bindAccount: () => true })
  const lost = await run()
  assert.equal(lost.status, 'unknown')
  assert.deepEqual(lost.completion?.record(), {
    wire: 'transport',
    http: undefined,
    finish: 'absent',
    usage: 'missing',
    cause: 'transport',
    requestSha256: undefined,
  })
  assert.equal(mock.mock.callCount(), 1)
  mock.mock.restore()
  const missing = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ finish_reason: 'length', message: { content: 'partial' } }] })
  )
  const capped = await run()
  assert.equal(capped.status, 'failed')
  assert.equal(capped.usage, undefined)
  assert.equal(capped.completion?.record()?.cause, 'output_limit')
  assert.equal(capped.completion?.record()?.usage, 'missing')
  assert.equal(missing.mock.callCount(), 1)
})

test('Stream failures retain a complete usage frame, ignore malformed trailers and never deliver partial content', async (t) => {
  const frame = (obj: object) => `data: ${JSON.stringify(obj)}\n\n`
  const rows =
    frame({ id: 'test-id', choices: [{ delta: { content: 'private-preview' } }] }) +
    frame({ usage, choices: [] })
  for (const ending of [
    '',
    'data: {invalid',
    frame({ error: { message: 'private-error' } }),
    'data: [DONE]',
  ]) {
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(rows + ending, { headers: { 'Content-Type': 'text/event-stream' } })
    )
    const invoke = () =>
      completion('https://example.invalid', '', 'offline', { signal, onDelta() {} }, '百炼')
    if (ending === 'data: [DONE]')
      assert.deepEqual(await invoke(), { rawResponse: 'private-preview', usage: measured })
    else
      await assert.rejects(invoke(), (error) => {
        assert(error instanceof CompletionResponseError)
        assert.deepEqual(error.usage, measured)
        assert.equal(error.receipt, 'test-id')
        assert.doesNotMatch(JSON.stringify(error), /private-/)
        return true
      })
    assert.equal(mock.mock.callCount(), 1)
    mock.mock.restore()
  }
})

test('Only bounded, internally consistent top-level JSON usage can accompany an HTTP failure', async (t) => {
  const resources = await bailianResources({ BAILIAN_API_KEY: 'offline-dummy' })
  assert(resources)
  const agent = createAgent(resources.accounts[0], resources.direct)
  assert(agent)
  const cases = [
    { body: { error: { message: 'private-text' }, usage }, expected: measured },
    { body: { error: { usage } } },
    { body: { usage, detail: 'x'.repeat(65536) } },
    { body: { usage: { ...usage, total_tokens: 2 } } },
    { body: { usage: { ...usage, completion_tokens: -1 } } },
    { body: { usage: { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 1 } } },
  ]
  for (const item of cases) {
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json(item.body, { status: 502 }))
    const result = await agent.run({
      prompt: 'offline',
      kind: 'consultation',
      signal,
      bindAccount: () => true,
    })
    assert.equal(result.status, 'unknown')
    assert.equal(result.completion?.record()?.cause, 'http')
    assert.equal(result.completion?.record()?.http, 502)
    assert.deepEqual(result.usage, 'expected' in item ? item.expected : undefined)
    assert.doesNotMatch(JSON.stringify(result), /private-text|x{100}/)
    assert.equal(mock.mock.callCount(), 1)
    mock.mock.restore()
  }
})

test('An SSE error ending cannot deliver a partial answer even with DONE and a usage-only trailer', async (t) => {
  const frame = (obj: object) => `data: ${JSON.stringify(obj)}\n\n`
  const rows = `${frame({ choices: [{ delta: { content: 'private-preview' } }] }) + frame({ choices: [{ finish_reason: 'error' }] }) + frame({ usage, choices: [] })}data: [DONE]\n\n`
  const mock = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(rows, { headers: { 'Content-Type': 'text/event-stream' } })
  )
  await assert.rejects(
    completion('https://example.invalid', '', 'offline', { signal, onDelta() {} }, '百炼'),
    (error) => {
      assert(error instanceof CompletionResponseError)
      assert.deepEqual(error.usage, measured)
      assert.doesNotMatch(JSON.stringify(error), /private-preview/)
      return true
    }
  )
  assert.equal(mock.mock.callCount(), 1)
})
