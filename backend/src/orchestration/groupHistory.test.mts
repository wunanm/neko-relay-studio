import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fixture } from './fixture.mts'

test('group creation and edits persist explicit history preference without dropping other settings', async (t) => {
  const localAgents = [{ agentId: 'codex', modelId: 'demo' }]
  const { request, restart } = await fixture(t, null, { localAgents })
  const index = 'orchestration/channels'
  const { people } = await request(index)
  const members = people.map((person: { id: string; defaultKey: unknown }) => ({
    id: person.id,
    key: person.defaultKey,
  }))
  const setup = { action: 'create', title: 'group', kind: 'group', members, groupHistory: false }
  await request(index, { ...setup, groupHistory: 1 }, 400)
  await request(index, { ...setup, kind: 'direct' }, 400)
  const { channel } = await request(index, setup)
  assert.equal(channel.preferences.history, false)
  const { id, revision } = channel
  await request(`${index}/${id}/preferences`, { action: 'pin', value: true })
  const edit = { ...setup, action: 'edit', id, revision, groupHistory: true }
  const result = await request(index, edit)
  assert.equal(result.channel.preferences.history, true)
  assert.ok(result.channel.preferences.pin)
  await request(index, { ...edit, groupHistory: false }, 409)
  await restart()
  const current = (await request(index)).channels.find((c: { id: string }) => c.id === id)
  assert.deepEqual(current.preferences, result.channel.preferences)
})
test('quoted group messages take priority within the available context and stay isolated', async (t) => {
  const sent: { history: [string, string][] }[] = []
  const localAgents = [
    {
      agentId: 'codex',
      modelId: 'demo',
      async run({ prompt }: { prompt: string }) {
        sent.push(JSON.parse(prompt.split('\n').at(-1) ?? ''))
        return { status: 'succeeded', summary: `reply ${sent.length}`, usage: { input: 1, output: 1 } }
      },
    },
  ]
  const { request } = await fixture(t, null, { localAgents })
  const index = 'orchestration/channels'
  const { people } = await request(index)
  const members = people.map((person: { id: string; defaultKey: unknown }) => ({
    id: person.id,
    key: person.defaultKey,
  }))
  const { channel } = await request(index, { action: 'create', title: 'group', kind: 'group', members })
  const room = `${index}/${channel.id}/room`
  const ask = (message: string, extra = {}) =>
    request(room, {
      revision: 1,
      key: randomUUID(),
      message,
      target: members[0].id,
      optionKey: members[0].key,
      ...extra,
    })
  const quote = randomUUID()
  await ask('quoted', { key: quote })
  await ask('also', { quote, groupHistory: true })
  assert.deepEqual(
    sent[sent.length - 1].history.map((pair: unknown[]) => pair[1]),
    ['reply 1', 'quoted']
  )
  for (let i = 0; i < 4; i++) await ask(`recent ${i}`)
  await ask('with history', { quote, groupHistory: true })
  const history = sent[sent.length - 1].history
  assert.equal(history.length, 12)
  assert.equal(history.at(-1)?.[1], 'quoted')
  assert.ok(history.some((pair: string[]) => pair[1] === 'recent 3'))
  await ask('only quote', { quote, groupHistory: false })
  assert.deepEqual(sent[sent.length - 1].history, [['user', 'quoted']])
  const long = randomUUID()
  await ask('X'.repeat(2500), { key: long })
  await ask('Y'.repeat(2500))
  await ask('cap', { quote: long, groupHistory: true })
  const bounded = sent[sent.length - 1].history
  assert.equal(bounded.at(-1)?.[1], 'X'.repeat(2500))
  assert.ok(bounded.some(([, text]: [unknown, string]) => text === 'Y'.repeat(2500)))
  for (let index = 0; index < 5; index++) await ask('长'.repeat(6500))
  await ask('bounded', { quote: long, groupHistory: true })
  const recent = sent[sent.length - 1].history
  assert.equal(recent.at(-1)?.[1], 'X'.repeat(2500))
  assert.ok(recent.length <= 24)
  assert.ok(recent.reduce((total: number, pair: string[]) => total + pair[1].length, 0) <= 32000)
})
