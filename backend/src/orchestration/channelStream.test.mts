import { required } from '../required.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createRelayServer } from '../server.mts'
import { tcpPort } from '../tcpPort.mts'
import { relayTool, readDecision } from './drivers/relayTool.mts'
import { fixture } from './fixture.mts'
import { textAgents } from './textAgents.mts'
import { channelStream } from './channelStream.mts'

const decision = (action: string, text: string, extra = {}) =>
  JSON.stringify({ action, text, to: '', question: '', options: [], ...extra })
const tool = (args: string) => ({
  type: 'function',
  id: 'result',
  function: { name: 'submit_relay', arguments: args },
})
test('structured tool has one authorized shape, no footer, prose, duplicate calls or arbitrary target keys', () => {
  const valid = decision('done', 'delivered')
  const call = tool(valid)
  assert.equal(required(readDecision({ toolCalls: [call] }), 'readDecision').text, 'delivered')
  assert.equal(required(readDecision({ summary: valid }), 'readDecision').action, 'done')
  assert.equal(
    required(readDecision({ toolCalls: [call], summary: '审查完成，下面提交决定。' }), 'readDecision').text,
    'delivered'
  )
  for (const summary of [
    `这里是结果：\n${valid}\n已提交。`,
    `\`\`\`json\n${valid}\n\`\`\``,
    '{"action":"done","text":"delivered"}',
  ]) {
    assert.equal(required(readDecision({ summary }), 'readDecision').text, 'delivered')
  }
  for (const summary of [
    valid + valid,
    '{"action":"ask","action":"done","text":"ok"}',
    '{"action":"next","text":"ok","to":"a"}',
    `NEKO_NEXT\n${valid}`,
  ])
    assert.equal(readDecision({ summary }), undefined)
  for (const response of [
    { summary: 'answer\nNEKO_NEXT {"to":"dsh","question":"hello"}' },
    { summary: `prefix${valid}` },
    { summary: valid, toolCalls: [call] },
    { toolCalls: [call, call] },
    { toolCalls: [{ ...call, function: { name: 'other', arguments: valid } }] },
    { summary: decision('next', 'draft', { to: 'dsh', question: 'q', path: 'extra' }) },
    { summary: decision('verified', 'yes', { to: 'dsh' }) },
    { summary: decision('done', '') },
  ]) {
    assert.equal(readDecision(response), undefined)
  }
})
test('native adapter passes function definitions without executing unrelated tools', async () => {
  const seen: { tools: { function: { name: string } }[] }[] = []
  const accounts = [
    { providerId: 'bailian', connectionId: 'dsh-direct', configVersion: 1, accountKey: 'fixture' },
  ]
  const agents = textAgents({}, accounts, {
    modelId: 'test',
    invoke: async (args: (typeof seen)[number]) => {
      seen.push(args)
      return { toolCalls: [tool(decision('done', 'native'))], usage: { input: 1, output: 1 } }
    },
  })
  const response = await agents[0].run({
    prompt: 'question',
    bindAccount: () => true,
    tools: [relayTool],
    signal: new AbortController().signal,
    quote: undefined,
  })
  assert.equal(seen[0].tools[0].function.name, 'submit_relay')
  assert.equal(required(readDecision(response), 'readDecision').text, 'native')
})
test('native function routes through host, mixed CLI JSON review and receipt settlement', async (t) => {
  const calls: import('../contracts.mjs').AgentRun[] = []
  const localAgents = ['codex', 'dsh'].map((agentId) => ({
    agentId,
    modelId: agentId,
    async run(req: import('../contracts.mjs').AgentRun) {
      calls.push(req)
      return {
        status: 'succeeded',
        usage: { input: 2, output: 1 },
        ...(agentId === 'codex'
          ? { toolCalls: [tool(decision('done', '作品'))] }
          : { summary: decision('verified', '符合要求') }),
      }
    },
  }))
  const { request } = await fixture(t, null, { localAgents })
  const url = 'orchestration/channels'
  const members = (await request(url)).people.map((p: { id: string; defaultKey: unknown }) => ({
    id: p.id,
    key: p.defaultKey,
  }))
  const { channel } = await request(url, { action: 'create', kind: 'group', title: 'tools', members })
  const result = await request(`${url}/${channel.id}/room`, {
    target: 'codex',
    revision: 1,
    key: randomUUID(),
    optionKey: members[0].key,
    message: '交付',
    relay: { members, limit: 2, reviewer: 'dsh' },
  })
  assert.equal(result.messages.at(-1).relay.kind, 'reviewed')
  assert.equal(result.receipts.length, 2)
  for (const req of calls) {
    assert.deepEqual(req.tools, [relayTool])
    assert.deepEqual(req.outputSchema, relayTool.function.parameters)
    assert.doesNotMatch(req.prompt, /NEKO_(DONE|ASK|NEXT)/)
  }
})
test('event log expires safely and never replays across channels', () => {
  const feed = channelStream()
  const frames: { cursor: string; data: Record<string, unknown> }[] = []
  const send = (cursor: string, data: (typeof frames)[number]['data']) => frames.push({ cursor, data })
  feed.connect('a', null, () => 1, send)
  for (let i = 0; i < 150; i++) feed.publish('a', { i })
  feed.connect('a', frames[1].cursor, () => 2, send)
  assert.equal(required(frames.at(-1), 'at').data.snapshot, 2)
  feed.connect('b', frames[2].cursor, () => 3, send)
  assert.equal(required(frames.at(-1), 'at').data.snapshot, 3)
  feed.close()
})
test('private SSE streams only new content, resumes from a cursor, updates withdrawals and isolates channels', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neko-private-'))
  const prompts: string[] = []
  const server = await createRelayServer({
    port: 0,
    projectRoot: root,
    env: {},
    dataFile: path.join(root, 'tasks.json'),
    sessionToken: 'test-local',
    orchestration: {
      localAgents: [
        {
          agentId: 'codex',
          modelId: 'demo',
          async run({ prompt, onDelta }) {
            prompts.push(prompt)
            required(onDelta, 'onDelta')({ type: 'reasoning', textDelta: 'hidden' })
            for (const textDelta of ['你好', '世界'])
              required(onDelta, 'onDelta')({ type: 'message_delta', textDelta })
            return { status: 'succeeded', summary: '你好世界', usage: { input: 5, output: 4 } }
          },
        },
      ],
    },
  })
  const abort = new AbortController()
  t.after(async () => {
    abort.abort()
    await server.shutdown()
    await rm(root, { recursive: true, force: true })
  })
  const url = `http://127.0.0.1:${tcpPort(server)}/api/orchestration/channels`
  const headers = { 'x-neko-session': 'test-local', 'content-type': 'application/json' }
  async function api(suffix: string, body?: unknown, status = 200) {
    const res = await fetch(url + suffix, {
      headers,
      method: body ? 'POST' : 'GET',
      body: JSON.stringify(body),
    })
    const data = await res.json()
    assert.equal(res.status, status, JSON.stringify(data).slice(0, 200))
    return data
  }
  const seat = { id: 'codex', key: (await api('')).people[0].defaultKey }
  const create = async (title: string) =>
    `/${(await api('', { action: 'create', kind: 'group', title, members: [seat] })).channel.id}`
  const first = await create('first'),
    second = await create('second')
  const pathEvents = `${url + first}/events`
  assert.equal((await fetch(pathEvents)).status, 401)
  async function stream(last?: string) {
    const res = await fetch(pathEvents, {
      headers: { ...headers, ...(last ? { 'last-event-id': last } : {}) },
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(12000)]),
    })
    assert.equal(res.status, 200)
    const reader = required(res.body, 'res.body').pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    return async () => {
      while (!buffer.includes('data: ') || !buffer.split('data: ')[1].includes('\n\n')) {
        const { done, value } = await reader.read()
        assert.equal(done, false)
        buffer += value
      }
      const start = buffer.indexOf('id: '),
        end = buffer.indexOf('\n\n', start)
      const [id, payload] = buffer.slice(start, end).split('\n')
      buffer = buffer.slice(end + 2)
      return { cursor: id.slice(4), data: JSON.parse(payload.slice(6)) }
    }
  }
  const next = await stream()
  const init = await next()
  assert.equal(init.data.snapshot.messages.length, 0)
  const message = {
    revision: 1,
    key: randomUUID(),
    message: '不要留在历史里',
    incremental: true,
    target: 'codex',
    optionKey: seat.key,
  }
  await api(`${second}/room`, { key: randomUUID(), revision: 1, message: 'only-other' })
  const files = [
    { name: 'a.ts', text: 'example-1' },
    { name: 'b.ts', text: 'example-2' },
  ]
  await api(`${first}/room`, { ...message, attachments: Array(7).fill(files[0]) }, 400)
  await api(`${first}/room`, { ...message, attachments: [files[0], { name: '.env', text: 'token' }] }, 400)
  assert.equal(prompts.length, 0)
  assert.deepEqual(await api(`${first}/room`, { ...message, attachments: files }), { accepted: true })
  const start = await next(),
    left = await next(),
    right = await next(),
    final = await next()
  assert.equal(start.data.messages.length, 1)
  assert.equal(start.data.messages[0].id, message.key)
  assert.deepEqual([left.data.chunk.offset, right.data.chunk.offset], [0, 2])
  assert.equal(left.data.chunk.text + right.data.chunk.text, '你好世界')
  assert.equal(left.data.messages, undefined)
  const sent = JSON.parse(required(required(prompts.at(-1), 'at').split('\n').at(-1), 'payload'))
  assert.deepEqual(sent.attachments, files)
  assert.equal(Object.keys(sent).at(-1), 'message')
  assert.equal(sent.message, message.message)
  assert.equal(final.data.receipts[0].output, 4)
  assert.doesNotMatch(JSON.stringify([start, left, right, final]), /hidden|example-1|only-other/)
  const resume = await stream(left.cursor)
  assert.deepEqual(await resume(), right)
  assert.deepEqual(await resume(), final)
  await api(`${second}/room`, { action: 'withdraw', revision: 1, key: message.key }, 409)
  await api(`${first}/room`, { action: 'withdraw', revision: 1, key: message.key, incremental: true })
  assert.equal((await next()).data.messages[0].kind, 'withdrawn')
  await api(`${first}/room`, { ...message, key: randomUUID(), regenerate: message.key }, 409)
  await api(`${first}/room`, { ...message, key: randomUUID(), message: 'next', groupHistory: true })
  assert.doesNotMatch(required(prompts.at(-1), 'at'), /不要留在历史里|example-1/)
  assert.equal((await api(`${first}/room`)).receipts.length, 2)
})

test('one serialization per frame, explicit replay barrier, bounded channel listeners', () => {
  const stream = channelStream(),
    chunks: (string | undefined)[] = []
  let cursor = ''
  const send = (id: string, _data: unknown, encoded?: string) => {
    cursor = id
    chunks.push(encoded)
  }
  const stops = Array.from({ length: 8 }, () =>
    stream.connect(
      'group',
      null,
      () => 1,
      (id: string, data: unknown, encoded?: string) => send(id, data, encoded)
    )
  )
  assert.throws(
    () =>
      stream.connect(
        'group',
        null,
        () => 1,
        () => {}
      ),
    { status: 429 }
  )
  let count = 0
  stream.publish('group', {
    toJSON() {
      count++
      return 'old'
    },
  })
  assert.equal(count, 1)
  assert.equal(chunks.filter((value) => value === '"old"').length, 8)
  const before = cursor
  stops[0]()
  stream.publish('group', { withdraw: 'key' }, true)
  const replay: unknown[] = []
  stream.connect(
    'group',
    before,
    () => 2,
    (_id: unknown, data: unknown) => replay.push(data)
  )
  assert.deepEqual(replay, [{ snapshot: 2 }])
  stream.close()
})
