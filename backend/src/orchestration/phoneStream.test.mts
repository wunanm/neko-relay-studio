import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventParser, phoneEvents, phoneRequests } from '../../../frontend/src/phone/phoneStream.ts'
import { phoneFrame, phoneSync } from '../../../packages/protocol/phone.mts'
import { required } from '../required.mts'

function stream(text: string) {
  const bytes = new TextEncoder().encode(text)
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }
  )
}
function handlers() {
  const frames: unknown[] = []
  const state = { synced: 0, expired: 0, interrupted: 0, frames }
  const callbacks = {
    ready() {},
    interrupted() {
      state.interrupted++
    },
    expired() {
      state.expired++
    },
    onSync() {
      state.synced++
    },
    onFrame(value: unknown) {
      frames.push(value)
    },
  }
  return { state, callbacks }
}
test('phone SSE parses split CRLF, multiple data lines, comments and only complete frames', () => {
  const frames: unknown[] = []
  const parse = eventParser((...row) => frames.push(row))
  for (const fragment of ': keepalive\r\n\r\nid: 8.3\r\ndata: {"text":\r\ndata: "猫猫！"}\r\n\r\nevent: sync\ndata: {}\n\ndata:{"unfinished":')
    parse(fragment)
  assert.deepEqual(frames, [
    ['message', '8.3', { text: '猫猫！' }],
    ['sync', '', {}],
  ])
})
test('split UTF-8 resumes the last applied cursor only in the same channel and pairing', async () => {
  const calls: { headers: Record<string, unknown>; url: string; method: string; credentials: string }[] = []
  const { state, callbacks } = handlers()
  const events = phoneEvents(callbacks, async (url, options) => {
    assert(options.method && options.credentials)
    calls.push({
      url,
      ...options,
      headers: Object.fromEntries(Object.entries(options.headers ?? {})),
      method: options.method,
      credentials: options.credentials,
    })
    return stream(
      ': keepalive\n\nid: 8.5\ndata: {"chunk":{"offset":0,"key":"m","text":"多字节喵~"}}\n\nevent: sync\ndata: {}\n\nid: 8.6\ndata: {"text":"incomplete"}'
    )
  })
  await events.watch('tab-a', 'a')
  await events.watch('tab-a', 'a')
  await events.watch('tab-a', 'b')
  events.reset()
  await events.watch('tab-b', 'b')
  assert.equal(state.interrupted, 4)
  assert.equal(state.synced, 4)
  assert.deepEqual(state.frames, Array(4).fill({ chunk: { offset: 0, key: 'm', text: '多字节喵~' } }))
  assert.deepEqual(
    calls.map((call) => call.headers['Last-Event-ID']),
    [undefined, '8.5', undefined, undefined]
  )
  assert.deepEqual(
    calls.map((call) => call.headers['X-Neko-Device']),
    ['tab-a', 'tab-a', 'tab-a', 'tab-b']
  )
  assert(
    calls.every(
      (call) => call.url === '/events' && call.method === 'POST' && call.credentials === 'same-origin'
    )
  )
})
test('late stream headers from the previous channel cannot expire or reconnect the current one', async () => {
  const headers = Promise.withResolvers<Response>()
  const { callbacks, state } = handlers()
  const events = phoneEvents(callbacks, async (_url, options) =>
    JSON.parse(String(options.body)).channelId === 'a'
      ? headers.promise
      : stream('id: b.1\ndata: {"snapshot":{}}\n\n')
  )
  const old = events.watch('tab', 'a')
  await events.watch('tab', 'b')
  headers.resolve(new Response('', { status: 401 }))
  await old
  assert.equal(state.expired, 0)
  assert.equal(state.interrupted, 1)
  assert.deepEqual(state.frames, [{ snapshot: {} }])
})
test('a failed chunk application requires a new snapshot and never retries an action', async () => {
  const { callbacks } = handlers()
  const cursors: unknown[] = []
  const events = phoneEvents(
    {
      ...callbacks,
      onFrame(frame) {
        if (frame.chunk) throw Error('invalid offset')
      },
    },
    async (url, options) => {
      assert.equal(url, '/events')
      cursors.push(new Headers(required(options.headers, 'headers')).get('Last-Event-ID') ?? undefined)
      return stream(
        'id: a.1\ndata: {"snapshot":{}}\n\nid: a.2\ndata: {"chunk":{"offset":8,"key":"m","text":"x"}}\n\n'
      )
    }
  )
  await events.watch('tab', 'a')
  await events.watch('tab', 'a')
  assert.deepEqual(cursors, [undefined, undefined])
})
test('disconnect cancels stale sync and approval bodies without replay or invalidating new requests', async () => {
  const late = Promise.withResolvers()
  const calls: string[] = []
  const requests = phoneRequests(async (url, options) => {
    calls.push(url)
    if (new Headers(required(options.headers, 'headers')).get('X-Neko-Device') === 'new')
      return Response.json({ revision: 2 })
    return { status: 401, ok: false, json: () => late.promise } as Response
  })
  const sync = requests.send('/sync', {}, 'old')
  const approval = requests.send('/approve', {}, 'old')
  await Promise.resolve()
  requests.reset()
  const fresh = requests.send('/sync', {}, 'new')
  late.resolve({ error: 'old session' })
  await assert.rejects(sync, { name: 'AbortError' })
  await assert.rejects(approval, { name: 'AbortError' })
  assert.deepEqual((await fresh).result, { revision: 2 })
  assert.deepEqual(calls, ['/sync', '/approve', '/sync'])
})

test('phone boundary rejects malformed snapshots and chunks, strips desktop-only fields', () => {
  const snapshot = { revision: 'v1', until: 42, rights: { chat: false }, tasks: [] }
  assert.deepEqual(phoneSync.parse(snapshot), snapshot)
  for (const invalid of [
    { ...snapshot, rights: { chat: 'true' } },
    { ...snapshot, unchanged: true },
    { ...snapshot, rights: { write: true, unknown: true } },
  ])
    assert.equal(phoneSync.safeParse(invalid).success, false)
  const visible = {
    id: 'm',
    kind: 'delivery',
    at: 'today',
    text: 'ok',
    delivery: { title: '选择', files: 1 },
  }
  assert.deepEqual(phoneFrame.parse({ messages: [{ ...visible, profile: { private: true } }] }), {
    messages: [visible],
  })
  for (const invalid of [
    { chunk: { offset: -1, text: 'x', key: 'k' } },
    { snapshot: {}, resumed: true },
    { messages: [{ ...visible, delivery: { title: '选择', files: ['secret.md'] } }] },
  ])
    assert.equal(phoneFrame.safeParse(invalid).success, false)
})
