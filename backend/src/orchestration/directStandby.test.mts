import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as next } from 'node:timers/promises'
import { createStandby } from './drivers/antigravity/standby.mjs'
import { fixture } from './fixture.mjs'
import { randomUUID } from 'node:crypto'

function setup(t: import('node:test').TestContext, ttl = 25000) {
  const sessions: {
    model: string
    prompts: string[]
    signal: AbortSignal
    resolve: (answer: string) => void
    onDelta: (event: string) => void
    onProviderProgress: (event: string) => void
  }[] = []
  const pool = createStandby(
    ({ model, open, signal, onDelta, onProviderProgress }) =>
      new Promise((resolve, reject) => {
        const prompts: string[] = []
        sessions.push({
          model,
          prompts,
          signal,
          resolve,
          onDelta: (text) => Reflect.apply(onDelta, undefined, [text]),
          onProviderProgress,
        })
        signal.addEventListener('abort', () => reject(Error('stopped')), { once: true })
        open((prompt) => {
          prompts.push(prompt)
          return true
        })
      }),
    ttl,
    0
  )
  t.after(() => pool.close())
  const controller = new AbortController()
  const events: unknown[] = []
  const request = {
    handoffPrompt: 'authorized',
    model: 'm',
    signal: controller.signal,
    onDelta: (e: unknown) => events.push(e),
    onProviderProgress: (value: unknown) => events.push(value),
  }
  return { pool, sessions, request, controller, events }
}
test('one empty standby is scoped to a seat, revision, private channel and model; a prompt is submitted once', async (t) => {
  const { pool, sessions, request, events } = setup(t)
  assert(pool.prepare('room-1', 'm'))
  assert(!pool.prepare('room-1', 'm'))
  await next()
  assert.equal(pool.take('room-2', request), undefined)
  assert.equal(pool.take('room-1', { ...request, model: 'other' }), undefined)
  const [slot] = sessions
  assert.deepEqual(slot.prompts, [])
  const answer = pool.take('room-1', request)
  assert.equal(pool.take('room-1', request), undefined)
  assert.deepEqual(slot.prompts, ['authorized'])
  slot.onDelta('text')
  slot.onProviderProgress('result')
  slot.resolve('receipt')
  assert.equal(await answer, 'receipt')
  assert.deepEqual(events, ['warm', 'text', 'result'])
})
test('standby rejects unsolicited output, shutdown and invalidation never write a prompt', async (t) => {
  const { pool, sessions, request, events } = setup(t)
  for (const action of ['unexpected', 'change', 'shutdown']) {
    assert(pool.prepare('room', 'm'))
    await next()
    const slot = sessions.at(-1)
    assert(slot)
    if (action === 'unexpected') slot.onDelta('unexpected')
    if (action === 'change') pool.invalidate()
    if (action === 'shutdown') await pool.close()
    assert.equal(pool.take('room', request), undefined)
    assert(slot.signal.aborted)
    assert.deepEqual(slot.prompts, [])
  }
  assert(!pool.prepare('room', 'm'))
  assert.deepEqual(events, [])
})
test('expired standby is discarded; a claimed turn follows caller cancellation, never replayed', async (t) => {
  const { pool, sessions, request, controller } = setup(t, 30)
  pool.prepare('room', 'm')
  await new Promise((resolve) => setTimeout(resolve, 65))
  assert(sessions[0].signal.aborted)
  assert.equal(pool.take('room', request), undefined)
  pool.prepare('room', 'm')
  await next()
  const answer = pool.take('room', request)
  controller.abort()
  assert(answer)
  await assert.rejects(answer, /stopped/)
  assert.deepEqual(sessions[1].prompts, ['authorized'])
  assert.equal(pool.take('room', request), undefined)
})
test('legacy CLI warmup only admits ready direct seats and keeps drafts, messages and usage separate', async (t) => {
  const starts: string[] = [],
    calls: unknown[] = []
  const { request } = await fixture(t, null, {
    localAgents: [
      {
        agentId: 'neko:gemini-4-neon-medium',
        modelId: 'gemini-4-neon-medium',
        prepareDirect: (key: string) => {
          starts.push(key)
          return true
        },
        async run({ directScope }: { directScope: unknown }) {
          calls.push(directScope)
          return { status: 'succeeded', summary: '好了喵~', usage: { input: 12, output: 4 } }
        },
      },
    ],
  })
  const base = 'orchestration/channels'
  const person = (await request(base)).people.find((p: { id: string }) => p.id === 'neko')
  const seat = { id: person.id, key: person.defaultKey }
  for (const kind of ['group', 'direct']) {
    const { channel } = await request(base, { action: 'create', kind, title: kind, members: [seat] })
    const route = `${base}/${channel.id}`
    const config = { revision: channel.revision, optionKey: seat.key }
    assert.equal((await request(`${route}/standby`, { ...config, revision: -1 })).started, false)
    assert.equal((await request(`${route}/standby`, { ...config, optionKey: 'unknown' })).started, false)
    assert.equal((await request(`${route}/standby`, config)).started, kind === 'direct')
    const room = await request(`${route}/room`)
    assert.equal(room.messages.length, 0)
    assert.equal(room.receipts.length, 0)
    assert.equal(calls.length, 0)
    if (kind === 'direct') {
      const data = await request(`${route}/room`, {
        ...config,
        message: 'test',
        target: seat.id,
        key: randomUUID(),
      })
      assert.equal(data.messages.at(-1).text, '好了喵~')
      assert.equal(data.receipts.length, 1)
      assert.deepEqual(calls, starts)
      assert.equal(starts.length, 1)
    }
  }
})

test('group prewarm validates the active seat and revision and sends no chat content', async (t) => {
  const starts: string[] = []
  const calls: string[] = []
  const { request } = await fixture(t, null, {
    localAgents: [
      {
        agentId: 'neko:gemini-4-neon-medium',
        modelId: 'gemini-4-neon-medium',
        prepareAcp(key: string) {
          starts.push(key)
          return true
        },
        async run({ seatScope }: { seatScope: string }) {
          calls.push(seatScope)
          return { status: 'succeeded', summary: 'ok', usage: { input: 1, output: 1 } }
        },
      },
      { agentId: 'codex', modelId: 'gpt-5', run: async () => assert.fail('wrong seat') },
    ],
  })
  const base = 'orchestration/channels'
  const { people } = await request(base)
  const members = ['codex', 'neko'].map((id) => ({
    id,
    key: people.find((person: { id: string }) => person.id === id).defaultKey,
  }))
  const { channel } = await request(base, { action: 'create', kind: 'group', title: 'group', members })
  const route = `${base}/${channel.id}`
  const config = { revision: channel.revision, optionKey: members[1].key }
  for (const change of [{ revision: -1 }, { optionKey: members[0].key }, { optionKey: 'other' }])
    assert.equal((await request(`${route}/standby`, { ...config, ...change })).started, false)
  assert.equal((await request(`${route}/standby`, config)).started, true)
  assert.deepEqual(starts, [JSON.stringify([channel.id, channel.revision, members[1].key])])
  const room = await request(`${route}/room`)
  assert.equal(room.messages.length, 0)
  assert.equal(room.receipts.length, 0)
  assert.deepEqual(calls, [])
  await request(`${route}/room`, { ...config, target: 'neko', message: 'hello', key: randomUUID() })
  assert.deepEqual(calls, starts)
})
