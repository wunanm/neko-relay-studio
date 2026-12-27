import { required } from '../required.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createRelayServer } from '../server.mts'
import { tcpPort } from '../tcpPort.mts'

async function events(base: string, signal: AbortSignal) {
  const response = await fetch(`${base}/events`, { signal })
  assert.equal(response.status, 200)
  const reader = required(response.body, 'response.body').pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  return async () => {
    for (;;) {
      let end = buffer.indexOf('\n\n')
      while (end < 0) {
        const { value, done } = await reader.read()
        assert.ok(!done)
        buffer += value
        end = buffer.indexOf('\n\n')
      }
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      if (!block.startsWith('event: relay_state\n')) continue
      assert.doesNotMatch(block, /private|正文|partial|prompt|receipts|accountRef/)
      return JSON.parse(block.split('data: ')[1])
    }
  }
}

test('relay_state pushes scoped deltas and a reconnect snapshot without leaking chat text', async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'neko-relays-'))
  const release = Promise.withResolvers()
  const controller = new AbortController()
  const server = await createRelayServer({
    port: 0,
    env: {},
    dataFile: path.join(folder, 'tasks.json'),
    projectRoot: folder,
    orchestration: {
      localAgents: ['codex', 'dsh'].map((agentId) => ({
        agentId,
        modelId: 'test',
        capabilities: { tags: ['text'] },
        health: { status: 'available' },
        async run() {
          await release.promise
          return {
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'done',
              text: 'private 正文',
              to: '',
              question: '',
              options: [],
            }),
            usage: { input: 1, output: 3 },
          }
        },
      })),
    },
  })
  t.after(async () => {
    release.resolve(undefined)
    controller.abort()
    await server.shutdown()
    await rm(folder, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${tcpPort(server)}/api`
  const subscribe = () => events(base, AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]))
  const url = `${base}/orchestration/channels`
  const post = async (suffix: string, body: unknown) => {
    const response = await fetch(url + suffix, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const result = await response.json()
    assert.ok(response.ok, JSON.stringify(result))
    return result
  }
  const { people } = await (await fetch(url)).json()
  const members = ['codex', 'dsh'].map((id) => ({
    id,
    key: people.find((item: { id: string }) => item.id === id).defaultKey,
  }))
  const { channel } = await post('', { action: 'create', kind: 'group', title: 'private', members })
  const next = await subscribe()
  assert.deepEqual(await next(), { snapshot: [] })
  const key = randomUUID()
  const started = post(`/${channel.id}/room`, {
    revision: channel.revision,
    key,
    incremental: true,
    message: 'private',
    target: 'codex',
    optionKey: members[0].key,
    relay: { members, limit: 2 },
  })
  const delta = await next()
  assert.equal(delta.channelId, channel.id)
  assert.equal(delta.relays[0].relay.root, key)
  const resumed = await subscribe()
  assert.deepEqual(await resumed(), { snapshot: delta.relays })
  release.resolve(undefined)
  await started
  for (const read of [next, resumed]) assert.deepEqual(await read(), { channelId: channel.id, relays: [] })
  assert.deepEqual(await (await subscribe())(), { snapshot: [] })
})
