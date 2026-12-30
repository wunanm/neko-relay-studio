import type { AgentRun, RecordedCall } from '../contracts.mjs'
import { required } from '../required.mts'
import { stepFixture } from './sparseFixture.mts'

const submit = (action: string, text = '', extra = {}) =>
  JSON.stringify({ action, text, to: '', question: '', options: [], ...extra })

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { installChannels } from './channels.mts'
import { createCatTeam } from './drivers/antigravity/agent.mts'
import { channelDirectory } from './drivers/channelMembers.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { installRoom } from './room.mts'

const index = 'orchestration/channels'
test('channels / persistent roster, no task or token on create, CAS, isolated profiles and direct history', async (t) => {
  const calls: [string, string | undefined, string][] = []
  const localAgents = [
    'codex',
    'dsh',
    'neko:gemini-4-carbon-medium',
    'neko:gemini-4-carbon-high',
    'neko:claude-opus-5-5-low',
    'claude',
  ].map((agentId) => ({
    agentId,
    modelId: agentId.replace('neko:', ''),
    async run(req: AgentRun) {
      calls.push([agentId, req.reasoningEffort, req.prompt])
      return { status: 'succeeded', summary: 'done', usage: { input: 3, output: 1 } }
    },
  }))
  const { request, input, restart } = await fixture(t, undefined, { localAgents })
  const { people } = await request(index)
  assert.equal(people.length, 4)
  const member = (id: string, effort = '') => {
    const p = people.find((p: { id: string }) => p.id === id)
    return {
      id,
      key: effort ? p.options.find((o: { effort: string }) => o.effort === effort).key : p.defaultKey,
    }
  }
  const cc = member('claude'),
    gpt = member('codex', 'low'),
    fish = member('dsh', 'max')
  const create = async (members: unknown, kind = 'group') =>
    (await request(index, { action: 'create', title: 'test', members, kind })).channel
  const c = await create([cc, gpt]),
    direct = await create([fish], 'direct')
  assert.equal((await create([fish], 'direct')).id, direct.id)
  assert.equal(c.tasks.length, 0)
  const route = (id: string) => `${index}/${id}/room`
  const ask = (m: { id: string; key: string }, extra = {}) => ({
    target: m.id,
    optionKey: m.key,
    revision: 1,
    message: 'help',
    key: randomUUID(),
    ...extra,
  })
  const path = route(c.id)
  await request(path, { message: 'local note', key: randomUUID(), revision: 1 })
  assert.equal(calls.length, 0)
  await request(path, ask(fish), 403)
  const msg = ask(cc)
  const r = await request(path, msg)
  assert.equal(r.channel.usage.tokens, 4)
  assert.equal(r.messages.at(-1).profile.driverId, 'Antigravity')
  assert.deepEqual(calls[0].slice(0, 2), ['neko:claude-opus-5-5-low', 'low'])
  await request(path, msg, 409)
  await request(route(direct.id), ask(fish, { message: 'private-only' }))
  await request(route(direct.id), ask(fish))
  assert.match(calls[2][2], /private-only/)
  assert.equal(calls[2][1], 'max')
  assert.equal((await request(`${index}/search`, { query: 'private-only' })).hits.length, 0)
  assert.equal((await request(`${index}/search`, { query: 'local note' })).hits[0].channelId, c.id)
  await request(path, ask(gpt, { quote: r.messages.at(-1).id, handoff: true }))
  assert.doesNotMatch(calls[3][2], /private-only|local note/)
  assert.equal(calls[3][1], 'low')
  const edit = { ...c, action: 'edit', members: [member('codex', 'high')] }
  await request(index, edit)
  await request(index, edit, 409)
  await request(path, ask(gpt), 409)
  await request(path, ask(gpt, { revision: 2 }), 409)
  await request(path, ask(cc, { revision: 2 }), 403)
  const { task } = await request(tasks, { ...input, channelId: c.id }, 201)
  await request(path, ask(member('codex', 'high'), { revision: 2, taskId: task.id }))
  await request(route(direct.id), ask(fish, { taskId: task.id }), 403)
  assert.equal((await request(`${tasks}/${task.id}/ledger`)).ledger.length, 1)
  await restart()
  const after = await request(path)
  assert.equal(after.channel.tasks[0].id, task.id)
  assert.equal(after.channel.usage.calls, 3)
  assert.equal(after.receipts.length, 3)
  assert.equal((await request(index)).channels.length, 2)
  assert.equal(after.channel.members[0].key, member('codex', 'high').key)
  assert.equal((await request('orchestration/budgets')).usage.day.calls, 5)
  assert.equal(calls.length, 5)
})
test('channels / Claude quota independent from Gemini, default AGY, no CLI fallback', async () => {
  const team = createCatTeam({
    detect: async () => ({ neko: true }),
    models: async () => [{ id: 'neko:claude-sonnet-5-5-medium', label: 'Claude' }],
    quota: async () => ({ text: 'Gemini Models\tWeekly\t85%\nClaude and GPT models\tWeekly\t0%' }),
  })
  await team.refresh(true)
  const { people } = channelDirectory([{ agentId: 'claude', modelId: 'cli' }, ...team.claude])
  assert.equal(people.length, 1)
  const chosen = people[0].options.find((o: { key: string }) => o.key === people[0].defaultKey)
  assert(chosen)
  assert.equal(chosen.driver, 'Antigravity')
  assert.equal(chosen.ready, false)
})
test('channels / v4 messages and receipts survive repeated schema migration', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT); INSERT INTO core_tasks VALUES('a','{"title":"A"}');
 CREATE TABLE core_ledger(invocation_id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES core_tasks(id),
 grant_id TEXT,agent_id TEXT,provider TEXT,model TEXT,phase TEXT,input_tokens INTEGER,output_tokens INTEGER,
 reserved_micros INTEGER,estimate_micros INTEGER,receipt TEXT,snapshot TEXT,updated_at TEXT);
 INSERT INTO core_ledger VALUES('m','a',NULL,'dsh','p','m','usage_recorded',8,9,NULL,NULL,NULL,'{}','now');`)
    db.exec(`CREATE TABLE IF NOT EXISTS core_room(
    seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE,
    id TEXT UNIQUE NOT NULL, peer TEXT NOT NULL, thread TEXT, sender TEXT NOT NULL,
    target TEXT, kind TEXT NOT NULL, quote TEXT, text TEXT NOT NULL, at TEXT NOT NULL, cards INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS room_by_task ON core_room(task_id,peer,seq)`)
    db.exec("INSERT INTO core_room VALUES(3,'a','key','dsh',NULL,'user','dsh','ask',NULL,'private','now',0)")
    installChannels(db)
    installChannels(db)
    assert.equal(required(db.prepare('SELECT count(*) n FROM core_channels').get(), 'get').n, 1)
    assert.equal(required(db.prepare('SELECT input_tokens FROM core_ledger').get(), 'get').input_tokens, 8)
    assert.deepEqual(
      [
        ...Object.values(
          required(db.prepare('SELECT seq,channel_id,peer,text FROM core_room').get(), 'room')
        ),
      ],
      [3, 'a', 'dsh', 'private']
    )
    assert.deepEqual(db.prepare('pragma foreign_key_check').all(), [])
  } finally {
    db.close()
  }
})

test('channel text task pins the selected route and effort, rejects outsiders and stale settings', async (t) => {
  const runs: unknown[][] = []
  const localAgents = ['codex', 'neko:claude-sonnet-5-5-low', 'dsh'].map((agentId) => ({
    agentId,
    modelId: agentId.replace('neko:', ''),
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run(req: AgentRun) {
      runs.push([agentId, req.reasoningEffort])
      return { status: 'succeeded', summary: 'answer', usage: { input: 2, output: 1 } }
    },
  }))
  const { request, input } = await fixture(t, undefined, { localAgents })
  const { people } = await request(index)
  const members = people
    .filter((p: { id: string }) => p.id !== 'dsh')
    .map((p: { id: string; options: { effort: string; key: string }[]; defaultKey: string }) => ({
      id: p.id,
      key:
        p.id === 'codex'
          ? required(
              p.options.find((o) => o.effort === 'high'),
              'find'
            ).key
          : p.defaultKey,
    }))
  const { channel } = await request(index, { action: 'create', title: 'channel', kind: 'group', members })
  const body = {
    ...input,
    mode: 'single',
    channelId: channel.id,
    channelRevision: 1,
    singleAgent: localAgents[1].agentId,
    approvalPolicy: { plan: 'auto', merge: 'required' },
  }
  await request(tasks, { ...body, channelRevision: 2 }, 409)
  await request(tasks, { ...body, singleAgent: 'dsh' }, 403)
  for (const id of ['codex', localAgents[1].agentId]) {
    const { task } = await request(tasks, { ...body, singleAgent: id, idempotencyKey: randomUUID() }, 201)
    assert.equal(task.channelSeats[0].agentId, id)
    assert.equal(
      task.channelSeats[0].modelId,
      required(
        localAgents.find((a) => a.agentId === id),
        'find'
      ).modelId
    )
    assert.equal(task.channelSeats[0].reasoningEffort, id === 'codex' ? 'high' : 'low')
    const done = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
    const call = done.orchestration.invocations[0],
      effort = id === 'codex' ? 'high' : 'low'
    assert.equal(call.effort, effort)
    assert.equal(call.profile.reasoningEffort, effort)
    const db = new DatabaseSync(`${input.workspacePath}/orchestration.sqlite`, { readOnly: true })
    try {
      const { snapshot } = required(
        db.prepare('SELECT snapshot FROM core_ledger WHERE invocation_id=?').get(call.id),
        'ledger'
      )
      assert.deepEqual(JSON.parse(String(snapshot)).profile, call.profile)
    } finally {
      db.close()
    }
    const { dimensions } = await import('./experience.mts')
    assert.notDeepEqual(
      dimensions(call, stepFixture({}), {}),
      dimensions({ ...call, profile: { ...call.profile, reasoningEffort: 'medium' } }, stepFixture({}), {})
    )
  }
  assert.deepEqual(runs, [
    ['codex', 'high'],
    ['neko:claude-sonnet-5-5-low', 'low'],
  ])
})

test('channel / parallel directed replies, streaming visibility, per-message cancellation and distinct receipts', async (t) => {
  const releases = new Map()
  const agents = ['codex', 'dsh', 'claude'].map((agentId) => ({
    agentId,
    modelId: agentId,
    run: ({
      signal,
      onDelta,
    }: {
      signal: AbortSignal
      onDelta: (arg1: { type: string; textDelta: string }) => void
    }) =>
      new Promise((resolve) => {
        releases.set(agentId, () =>
          resolve({
            status: 'succeeded',
            summary: 'final answer',
            usage: { input: 820, output: 15, cacheRead: 500, thinking: 7 },
          })
        )
        onDelta({ type: 'reasoning', textDelta: 'private' })
        onDelta({ type: 'message_delta', textDelta: `${agentId} partial` })
        signal.addEventListener('abort', () => resolve({ status: 'unknown' }))
      }),
  }))
  const { request } = await fixture(t, undefined, { localAgents: agents })
  const { people } = await request(index)
  assert(Array.isArray(people))
  const members = people.map((p: { id: string; defaultKey: string }) => ({ id: p.id, key: p.defaultKey }))
  const { channel: c } = await request(index, { action: 'create', title: 'test', kind: 'group', members })
  assert.equal((await request(`${index}/local`)).channels[0].id, c.id)
  const url = `${index}/${c.id}`
  const ask = (m: { id: string; key: string }) => ({
    target: m.id,
    optionKey: m.key,
    revision: 1,
    message: 'test',
    key: randomUUID(),
  })
  const a = ask(members[0]),
    b = ask(members[1])
  const first = request(`${url}/room`, a),
    second = request(`${url}/room`, b)
  for (let i = 0; i < 90 && releases.size !== 2; i++) await new Promise((r) => setTimeout(r, 15))
  const { activity } = await request(`${url}/activity`)
  assert.equal(activity.length, 2)
  assert.equal(activity.find((x: { key: string }) => x.key === a.key).partial, 'codex partial')
  await request(`${url}/room`, ask(members[0]), 409)
  await request(`${url}/room`, ask(members[2]), 409)
  await request(`${url}/room`, { message: 'local', key: randomUUID(), revision: 1 })
  await request(`${url}/room`, { action: 'cancel', key: a.key })
  await first
  assert.equal((await request(`${url}/activity`)).activity.length, 1)
  releases.get('dsh')()
  await second
  const data = await request(`${url}/room`)
  assert.equal(data.channel.usage.calls, 2)
  assert.equal(data.channel.usage.tokens, 835)
  assert.equal(data.receipts[0].cached, 500)
  assert.equal(data.receipts[0].thinking, 7)
  assert.equal(data.activity.length, 0)
  assert.equal(data.messages.filter((m: { kind: string }) => m.kind === 'reply').length, 1)
  assert.equal(
    (await request(index)).people
      .find((p: { id: string }) => p.id === 'dsh')
      .options.find((o: { key: string }) => o.key === b.optionKey).recent.min,
    835
  )
})
test('AGY / use a local tool-free preset only for consultation and retain usage breakdown', async (t) => {
  const { consultationArgs, parseNeko } = await import('./drivers/antigravity/cli.mts')
  const fs = await import('node:fs/promises'),
    { tmpdir } = await import('node:os'),
    { join } = await import('node:path')
  const dir = await fs.mkdtemp(join(tmpdir(), 'neko-light-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  assert.deepEqual(await consultationArgs(dir), ['--agent', 'neko-consult'])
  const spec = await fs.readFile(join(dir, '.agents/agents/neko-consult.md'), 'utf8')
  assert.match(spec, /excludeDefaultComponents: true/)
  assert.match(spec, /tools: \[\]/)
  assert.deepEqual(
    parseNeko(
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: '47',
          usage: {
            input_tokens: 740,
            output_tokens: 74,
            thinking_tokens: 71,
            cache_read_tokens: 0,
            total_tokens: 814,
          },
        },
      })
    ).usage,
    { input: 740, output: 74, thinking: 71, cacheRead: 0, reportedTotal: 814 }
  )
  const seen: unknown[] = []
  const team = createCatTeam({
    detect: async () => ({ neko: true }),
    models: async () => [{ id: 'neko:claude-sonnet-5-5-low' }],
    quota: async () => ({ text: 'Claude\tWeekly\t100%' }),
    invoke: async (p) => {
      seen.push(p.consultation)
      return { rawResponse: '47' }
    },
  })
  await team.refresh()
  for (const kind of ['consultation', 'execution'])
    await team.claude[0].run({ kind, prompt: 'test', bindAccount: () => true })
  assert.deepEqual(seen, [true, false])
})

test('approved read-only relay spends only on the selected next step and stops on done, replay, repeats or limit', async (t) => {
  const calls: string[] = []
  const localAgents = ['codex', 'dsh', 'claude'].map((agentId) => ({
    agentId,
    modelId: agentId,
    async run(req: RecordedCall) {
      assert.deepEqual(req.effectivePermissions.toolClasses, [])
      assert.equal(req.kind, 'consultation')
      calls.push(agentId)
      const next = agentId === 'codex' ? 'dsh' : 'codex'
      const summary =
        required(req.prompt, 'req.prompt').includes('finish-now') && agentId === 'dsh'
          ? submit('done', `answer ${agentId}`)
          : submit('next', `answer ${agentId}`, { to: next, question: `check ${next}` })
      return { status: 'succeeded', summary, usage: { input: 12, output: 2 } }
    },
  }))
  const { request } = await fixture(t, undefined, { localAgents })
  const { people } = await request(index)
  assert(Array.isArray(people))
  const members = people.map((p: { id: string; defaultKey: string }) => ({ id: p.id, key: p.defaultKey }))
  const { channel: c } = await request(index, { action: 'create', title: 'relay', members, kind: 'group' })
  const url = `${index}/${c.id}/room`
  const msg = () => ({
    key: randomUUID(),
    message: 'finish-now',
    target: 'codex',
    optionKey: members[0].key,
    revision: 1,
    relay: { members: members.slice(0, 2), limit: 5 },
  })
  const first = msg()
  await request(url, { ...first, relay: { ...first.relay, limit: 1000 } }, 400)
  await request(url, { ...first, context: true }, 400)
  await request(
    url,
    { ...first, relay: { members: [members[0], { id: 'dsh', key: 'stale' }], limit: 2 } },
    400
  )
  assert.equal(calls.length, 0)
  const result = await request(url, first)
  assert.deepEqual(calls, ['codex', 'dsh'])
  assert.equal(result.receipts.length, 2)
  assert.equal(result.messages[2].kind, 'relay')
  assert.equal(result.messages[2].sender, 'codex')
  assert.match(result.messages.at(-1).text, /2\/5.*完成/)
  await request(url, first, 409)
  assert.equal(calls.length, 2)
  const limited = await request(url, { ...msg(), message: 'continue', relay: { members, limit: 2 } })
  assert.match(limited.messages.at(-1).text, /2\/2.*上限/)
  const repeat = await request(url, { ...msg(), message: 'continue' })
  assert.match(repeat.messages.at(-1).text, /3\/5.*重复/)
  const no = await request(url, { ...msg(), relay: undefined })
  assert.equal(no.receipts.length, 8)
  const outside = await request(url, { ...msg(), relay: { members: [members[0], members[2]], limit: 2 } })
  assert.match(outside.messages.at(-1).text, /授权范围/)
  assert.equal(calls.length, 9)
})

test('stop a relay by its original request ID during a later step, even if the adapter returns a late handoff', async (t) => {
  const calls: string[] = []
  const localAgents = ['codex', 'dsh'].map((agentId) => ({
    agentId,
    modelId: agentId,
    async run({ signal }: { signal: AbortSignal }) {
      calls.push(agentId)
      if (agentId === 'dsh')
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      return {
        status: 'succeeded',
        summary: submit('next', `draft ${agentId}`, {
          to: agentId === 'codex' ? 'dsh' : 'codex',
          question: `review ${agentId}`,
        }),
        usage: { input: 34, output: 3 },
      }
    },
  }))
  const { request } = await fixture(t, undefined, { localAgents })
  const { people } = await request(index)
  assert(Array.isArray(people))
  const members = people.map((p: { id: string; defaultKey: string }) => ({ id: p.id, key: p.defaultKey }))
  const { channel: c } = await request(index, { action: 'create', title: 'stop', members, kind: 'group' })
  const url = `${index}/${c.id}`,
    key = randomUUID()
  const result = request(`${url}/room`, {
    key,
    message: 'read only',
    target: 'codex',
    optionKey: members[0].key,
    revision: 1,
    relay: { members, limit: 5 },
  })
  for (let i = 0; i < 100 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 15))
  assert.equal((await request(`${url}/activity`)).activity[0].relay.index, 2)
  const active = await request(`${index}/running`)
  assert.deepEqual(active.relays[0].relay.members, ['codex', 'dsh'])
  assert.equal(active.relays[0].relay.root, key)
  assert.equal(active.relays[0].channelId, c.id)
  await request('orchestration/recycle', { action: 'channel', ids: [c.id] }, 409)
  assert.equal('partial' in active.relays[0], false)
  await request(`${url}/room`, { action: 'cancel', key })
  const done = await result
  assert.deepEqual((await request(`${index}/running`)).relays, [])
  assert.deepEqual(calls, ['codex', 'dsh'])
  assert.match(done.messages.at(-1).text, /停止等待/)
  assert.equal(done.messages.filter((m: { kind: string }) => m.kind === 'reply').length, 1)
})

test('independent review is opt-in, bounded, blind, and cannot authorize another call', async (t) => {
  const calls: { agentId: string; prompt: string }[] = []
  let answer = submit('done', '成品'),
    review = submit('verified', '逐项检查，符合目标。')
  const localAgents = ['codex', 'dsh', 'claude'].map((agentId) => ({
    agentId,
    modelId: agentId,
    async run(req: AgentRun) {
      calls.push({ agentId, prompt: req.prompt })
      const summary = agentId === 'claude' ? review : answer
      return {
        status: 'succeeded',
        summary,
        usage: { input: 763, output: 34, cached: 1027, reportedTotal: 797 },
      }
    },
  }))
  const { request } = await fixture(t, undefined, { localAgents })
  const { people } = await request(index)
  assert(Array.isArray(people))
  const members = people.map((p: { id: string; defaultKey: string }) => ({ id: p.id, key: p.defaultKey }))
  const { channel } = await request(index, { action: 'create', title: 'review', members, kind: 'group' })
  const url = `${index}/${channel.id}/room`
  const send = (options = {}, status = 200) =>
    request(
      url,
      {
        message: '原始要求',
        key: randomUUID(),
        target: 'codex',
        optionKey: members[0].key,
        revision: 1,
        relay: { members, limit: 2, reviewer: 'claude', ...options },
      },
      status
    )
  await send({ reviewer: 'codex' }, 400)
  await send({ reviewer: 'outsider' }, 400)
  await send({ maxChars: -1 }, 400)
  await request(url, { key: randomUUID(), message: '历史泄露标记', revision: 1 })
  const data = await send()
  assert.deepEqual(
    calls.map((c) => c.agentId),
    ['codex', 'claude']
  )
  assert.match(calls[1].prompt, /原始要求/)
  assert.match(calls[1].prompt, /成品/)
  assert.doesNotMatch(calls[1].prompt, /历史泄露标记|codex|NEKO_NEXT/)
  assert.equal(data.receipts[0].outcome, 'reviewed')
  assert.equal(data.receipts[0].reportedTotal, 797)
  assert.equal(data.receipts[0].cached, 1027)
  assert.equal(data.channel.usage.tokens, 1594)
  assert.equal(data.messages.at(-1).quote, data.messages.find((m: { text: string }) => m.text === '成品').id)
  review = submit('revise', '缺少关键条件。')
  assert.equal((await send()).receipts[0].outcome, 'revision')
  review = submit('next', '继续交接', { to: 'dsh', question: '再检查' })
  assert.equal((await send()).receipts[0].outcome, 'invalid')
  assert.equal(calls.length, 6)
  for (const [raw, expected] of [
    [submit('done', '成品'), 'revision'],
    [submit('ask', '要哪种？', { question: '要哪种？' }), 'decision'],
    [submit('stalled', '没有进展'), 'stalled'],
    [submit('limit', '未完'), 'limit'],
    ['NEKO_DONE', 'invalid'],
    [submit('next', '继续', { to: 'claude', question: '跳过核对' }), 'limit'],
  ]) {
    answer = raw
    assert.equal((await send({ maxChars: 1 })).receipts[0].outcome, expected)
  }
  answer = submit('done', '甲'.repeat(1201))
  assert.equal((await send()).receipts[0].outcome, 'manual')
  assert.equal((await send({ reviewer: null })).receipts[0].outcome, 'candidate')
  assert.equal(calls.length, 14)
})

test('cancel during preflight must not dispatch or reserve a consultation', async (t) => {
  const { createOrchestrationApi } = await import('./api.mts')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const root = await mkdtemp(path.join(tmpdir(), 'neko-preflight-'))
  const probe = Promise.withResolvers<boolean>(),
    started = Promise.withResolvers()
  let calls = 0
  const api = createOrchestrationApi({
    dataFile: path.join(root, 'tasks.json'),
    env: {},
    broadcast() {},
    cardsAllowed() {
      started.resolve(undefined)
      return probe.promise
    },
    localAgents: ['codex', 'dsh'].map((agentId) => ({
      agentId,
      modelId: agentId,
      async run() {
        calls++
        return { status: 'succeeded', summary: '' }
      },
    })),
  })
  t.after(async () => {
    probe.resolve(false)
    await api.close()
    await rm(root, { recursive: true, force: true })
  })
  const base = `/api/${index}`
  const { people } = (await api.handle('GET', `${base}/local`)).body
  assert(Array.isArray(people))
  const members = people.map((p: { id: string; defaultKey: string }) => ({ id: p.id, key: p.defaultKey }))
  const { channel } = (
    await api.handle('POST', base, { action: 'create', title: 'probe', members, kind: 'group' })
  ).body
  assert(channel && typeof channel === 'object' && 'id' in channel)
  const url = `${base}/${channel.id}/room`,
    key = randomUUID()
  const sending = api.handle('POST', url, {
    key,
    target: 'codex',
    optionKey: members[0].key,
    revision: 1,
    message: 'test',
    cards: true,
    relay: { limit: 2, members },
  })
  await started.promise
  assert.equal((await api.handle('POST', url, { action: 'cancel', key })).status, 200)
  probe.resolve(false)
  assert.equal((await sending).body.code, 'CANCELLED')
  assert.equal(calls, 0)
  const snapshot = (await api.handle('GET', url)).body
  assert(Array.isArray(snapshot.receipts) && Array.isArray(snapshot.messages))
  assert.equal(snapshot.receipts.length, 0)
  assert.equal(snapshot.messages.length, 0)
})

test('bounded revision returns only to the author and a clean second review, with no repeat spending', async (t) => {
  const calls: { id: string; prompt: string }[] = [],
    answers: string[] = []
  const localAgents = ['codex', 'dsh'].map((agentId) => ({
    agentId,
    modelId: agentId,
    async run(req: AgentRun) {
      calls.push({ id: agentId, prompt: req.prompt })
      const next = answers.shift()
      return {
        status: 'succeeded',
        summary: next,
        usage: next?.includes('unknown feedback') ? undefined : { input: 210, output: 10 },
      }
    },
  }))
  const { request, restart } = await fixture(t, undefined, { localAgents })
  const members = (await request(index)).people.map((p: { id: string; defaultKey: string }) => ({
    id: p.id,
    key: p.defaultKey,
  }))
  const { channel } = await request(index, { action: 'create', title: 'revision', members, kind: 'group' })
  const url = `${index}/${channel.id}/room`
  const send = (options = {}, status = 200) =>
    request(
      url,
      {
        message: '只提交最终稿',
        key: randomUUID(),
        target: 'codex',
        optionKey: members[0].key,
        revision: 1,
        relay: { members, limit: 4, reviewer: 'dsh', reworks: 1, ...options },
      },
      status
    )
  await send({ limit: 3 }, 400)
  await send({ reviewer: null }, 400)
  await send({ reworks: 8 }, 400)
  answers.push(
    submit('done', 'first draft'),
    submit('revise', 'change to manual'),
    submit('done', 'second draft'),
    submit('verified', 'fixed')
  )
  const result = await send(),
    end = result.messages.at(-1)
  assert.deepEqual(
    calls.map((c) => c.id),
    ['codex', 'dsh', 'codex', 'dsh']
  )
  assert.match(calls[2].prompt, /first draft/)
  assert.match(calls[2].prompt, /change to manual/)
  assert.match(calls[3].prompt, /首稿已提交且被退回/)
  assert.match(calls[3].prompt, /second draft/)
  assert.doesNotMatch(calls[3].prompt, /first draft|change to manual/)
  assert.equal(end.relay.tokens, 880)
  assert.equal(end.relay.calls, 4)
  assert.equal(end.relay.unknown, 4)
  assert.equal(end.relay.reworks, 1)
  assert.equal(end.relay.kind, 'reviewed')
  assert.equal(result.messages.find((m: { id: string }) => m.id === end.relay.feedback).text, 'fixed')
  await restart()
  assert.deepEqual((await request(url)).messages.at(-1).relay, end.relay)
  answers.push(submit('done', 'first draft'), submit('revise', 'change'), submit('done', 'first draft'))
  assert.equal((await send()).messages.at(-1).relay.kind, 'stalled')
  assert.equal(calls.length, 7)
  answers.push(submit('done', '123456'), submit('done', 'ok'), submit('verified', 'good'))
  assert.equal((await send({ maxChars: 4 })).messages.at(-1).relay.kind, 'reviewed')
  assert.equal(calls.length, 10)
  answers.push(submit('done', 'x'), submit('revise', 'unknown feedback'))
  assert.equal((await send()).messages.at(-1).relay.missing, 1)
  assert.equal(calls.length, 12)
  answers.push(
    submit('ask', '大肥鱼', { question: '大肥鱼' }),
    submit('ask', '冲突', { question: '保留哪项？', options: ['原文', '长度'] })
  )
  assert.equal((await send()).messages.at(-1).relay.question, null)
  assert.deepEqual((await send()).messages.at(-1).relay.question, {
    prompt: '保留哪项？',
    options: ['原文', '长度'],
  })
  assert.equal(calls.length, 14)
  const resolveRound = (await request(url)).messages.at(-1).relay.root
  const answer = {
    resolveRound,
    revision: 1,
    target: 'codex',
    optionKey: members[0].key,
    message: '优先原文',
  }
  answers.push('已按原文处理')
  const resumed = await request(url, { ...answer, key: randomUUID() })
  assert.equal(resumed.messages.at(-2).kind, 'resume')
  assert.equal(resumed.messages.at(-2).quote, resolveRound)
  await request(url, { ...answer, key: randomUUID() }, 409)
  await request(url, { ...answer, key: randomUUID(), resolveRound: randomUUID() }, 400)
  assert.equal(calls.length, 15)
})

test('recycle entries survive restart, reject mixed projects and busy rooms and restore as a group', async (t) => {
  const route = 'orchestration/recycle'
  const localAgents = [
    {
      agentId: 'codex',
      modelId: 'test',
      capabilities: { tags: ['text'] },
      health: { status: 'available' },
      run: async () => {
        throw Error('no dispatch')
      },
    },
  ]
  const { request, input, restart } = await fixture(t, undefined, { localAgents })
  const ids = []
  for (let i = 0; i < 2; i++) {
    const { task } = await request(
      tasks,
      { ...input, mode: 'single', singleAgent: 'codex', idempotencyKey: randomUUID() },
      201
    )
    ids.push(task.id)
  }
  await request(route, { action: 'project', ids, path: 'wrong' }, 409)
  const { items } = await request(route, { action: 'project', ids, path: input.workspacePath })
  assert.equal(items.length, 2)
  assert.equal(items[0].batch, items[1].batch)
  await restart()
  assert.equal((await request(route)).items.length, 2)
  assert.equal((await request(`${tasks}/${ids[0]}`)).task.command, input.command)
  await request(route, { action: 'task', ids: [ids[0]] }, 409)
  assert.deepEqual((await request(route, { action: 'restore', batch: items[0].batch })).items, [])
  await request(route, { action: 'channel', ids: [ids[0]] }, 409)
  const { channel: c } = await request(index, {
    action: 'create',
    kind: 'group',
    title: 'empty',
    members: [{ id: 'codex', key: (await request(index)).people[0].defaultKey }],
  })
  assert.equal((await request(route, { action: 'channel', ids: [c.id] })).items[0].label, 'empty')
})

test('channel learning only suggests single calls for repeated, comparable redundant handoffs', async () => {
  const { relayAdvice } = await import('./relaySummary.mts')
  const rows = new Map(),
    messages = []
  for (let n = 0; n < 3; n++) {
    rows.set(n, {
      generation: 1,
      route: 'r',
      kind: 'candidate',
      tokens: 560,
      calls: 2,
      root: String(n),
      candidate: `${n}b`,
    })
    messages.push({ id: `${n}-reply`, text: '正文。' }, { id: `${n}b`, text: '正文' })
  }
  const group = { learning: 1, members: [{ key: 'r' }] }
  assert.deepEqual(relayAdvice(rows, messages, group), [{ key: 'r', rounds: 3, same: 3, mean: 560 }])
  assert.deepEqual(relayAdvice(rows, messages, { ...group, learning: 2 }), [])
  rows.get(1).missing = 1
  assert.deepEqual(relayAdvice(rows, messages, group), [])
})

test('delivery / separate speaker, count code points before review, never silently rewrite requested dialogue', async (t) => {
  const { inspectDelivery, literals } = await import('./delivery.mts')
  assert.deepEqual(
    literals('「连接中断，请重试」和“草稿已存在本机”').map((x) => x.count),
    [8, 7]
  )
  const clean = (x: string, goal = '写一句提示') => inspectDelivery(x, '大肥鱼', goal, 'text', 4)
  assert.equal(clean('大肥鱼：重试').body, '重试')
  assert.equal(clean('重试\n——大肥鱼').body, '重试')
  assert.equal(clean('大肥鱼：重试', '请保留「大肥鱼：重试」').changed, false)
  assert.equal(clean('大肥鱼：等等\n小龙：好').changed, false)
  assert.equal(clean('小龙：重试').changed, false)
  assert.equal(clean('😀，a\n').count, 4)
  const seen: string[] = [],
    answers: string[] = []
  const localAgents = ['dsh', 'codex'].map((agentId) => ({
    agentId,
    modelId: agentId,
    async run({ prompt }: { prompt: string }) {
      seen.push(prompt)
      return { status: 'succeeded', summary: answers.shift(), usage: { input: 9, output: 1 } }
    },
  }))
  const { request, restart } = await fixture(t, undefined, { localAgents })
  const members = (await request(index)).people.map((p: { id: string; defaultKey: string }) => ({
    id: p.id,
    key: p.defaultKey,
  }))
  const { channel } = await request(index, { action: 'create', title: 'delivery', members, kind: 'group' })
  const url = `${index}/${channel.id}/room`
  const send = (fields = {}, status = 200) =>
    request(
      url,
      {
        key: randomUUID(),
        revision: 1,
        message: '将「连接中断，请重试」改短',
        target: 'dsh',
        optionKey: members.find((m: { id: string }) => m.id === 'dsh').key,
        relay: { limit: 2, reviewer: 'codex', maxChars: 2, members, ...fields },
      },
      status
    )
  await send({ format: 'script' }, 400)
  answers.push(submit('done', '大肥鱼：重试'), submit('verified', '可直接使用。'))
  const result = await send({ format: 'line' })
  const end = result.messages.at(-1).relay
  assert.equal(end.kind, 'reviewed')
  assert.equal(end.chars, 2)
  assert.ok(end.cleaned)
  assert.equal(end.measured[0].count, 8)
  assert.match(seen[0], /计8字符/)
  assert.doesNotMatch(seen[1], /大肥鱼|dsh|NEKO_NEXT/)
  assert.match(seen[1], /"candidate":"重试"/)
  assert.match(seen[1], /"chars":2/)
  await restart()
  const candidate = (await request(url)).messages.find((m: { id: string }) => m.id === end.candidate)
  assert.equal(candidate.text, '重试')
  assert.equal(candidate.original, '大肥鱼：重试')
  for (const [format, answer] of [
    ['line', '重\n试'],
    ['json', '{!}'],
    ['text', '💡重试'],
  ]) {
    answers.push(submit('done', answer))
    assert.equal(
      (await send({ format, maxChars: format === 'text' ? 2 : 10 })).messages.at(-1).relay.kind,
      'revision'
    )
  }
  assert.equal(seen.length, 5)
  answers.push(submit('done', '大肥鱼：NEKO_DONE'))
  assert.equal((await send()).messages.at(-1).relay.kind, 'invalid')
})

test('channel / explicit single low effort only, no roster mutation, resumed cost persists', async (t) => {
  const calls: { prompt: string }[] = [],
    answers = ['重试', submit('ask', '', { question: '保留哪一项？', options: ['短', '长'] }), '已决定']
  const localAgents = [
    'codex',
    'dsh',
    'neko:gemini-4-carbon-medium',
    'neko:gemini-4-carbon-low',
    'neko:gemini-4-neon-low',
  ].map((agentId) => ({
    agentId,
    modelId: agentId.replace('neko:', ''),
    async run(req: AgentRun) {
      calls.push(req)
      return { status: 'succeeded', summary: answers.shift(), usage: { input: 20, output: 3 } }
    },
  }))
  const { request, restart } = await fixture(t, undefined, { localAgents })
  const people = (await request(index)).people
  assert(Array.isArray(people))
  const members = people.map((p: { id: string; defaultKey: string }) => ({ id: p.id, key: p.defaultKey }))
  const { channel } = await request(index, { action: 'create', title: 'quick', members, kind: 'group' })
  const url = `${index}/${channel.id}/room`
  const model = (name: string) =>
    people
      .find((p: { id: string }) => p.id === 'neko')
      .options.find((o: { modelId: string }) => o.modelId === name).key
  const quickKey = model('gemini-4-carbon-low')
  const msg = { target: 'neko', optionKey: model('gemini-4-carbon-medium'), revision: 1, message: '测试' }
  const post = (args: object, status = 200) => request(url, { ...msg, key: randomUUID(), ...args }, status)
  await post({ quickKey: model('gemini-4-neon-low') }, 409)
  await post({ quickKey: members[0].key }, 409)
  await post({ quickKey, relay: { members, limit: 2 } }, 409)
  const quick = await post({ quickKey })
  assert.equal(quick.receipts[0].effort, 'low')
  assert.equal(quick.channel.members.find((m: { id: string }) => m.id === 'neko').key, msg.optionKey)
  assert.doesNotMatch(calls[0].prompt, /NEKO_NEXT|history|context/)
  const root = randomUUID()
  const decision = await post({ key: root, relay: { members, limit: 2 } })
  assert.equal(decision.messages.at(-1).relay.kind, 'decision')
  assert.deepEqual(decision.messages.at(-1).relay.question.options, ['短', '长'])
  const resolved = await post({ resolveRound: root, message: '按短的做' })
  assert.equal(resolved.receipts[0].effort, 'medium')
  assert.equal(resolved.receipts[0].resume, root)
  await restart()
  const round = (await request(url)).messages.find((m: { id: string }) => m.id === `${root}-end`).relay
  assert.equal(round.calls, 2)
  assert.equal(round.tokens, 46)
  assert.equal(round.continuationTokens, 23)
  assert.equal(round.kind, 'decision')
  assert.equal(round.author, 'neko')
  assert.equal(calls.length, 3)
})

test('extended blind review receives complete candidate, tolerates one fenced marker, never leaks roles or file payloads', async (t) => {
  const draft = `${'测试'.repeat(2200)}结尾`
  const calls: string[] = [],
    answers = [submit('done', draft), submit('verified', '已核对结尾'), 'read', 'ok']
  const localAgents = ['codex', 'dsh'].map((agentId) => ({
    agentId,
    modelId: agentId,
    async run(req: AgentRun) {
      calls.push(req.prompt)
      return { status: 'succeeded', summary: answers.shift(), usage: { input: 20, output: 10 } }
    },
  }))
  const { request } = await fixture(t, undefined, { localAgents })
  const members = (await request(index)).people.map((p: { id: string; defaultKey: string }) => ({
    id: p.id,
    key: p.defaultKey,
    role: '私人职责',
  }))
  const { channel } = await request(index, { action: 'create', title: 'long', members, kind: 'group' })
  const url = `${index}/${channel.id}/room`
  const send = (extra: Record<string, unknown>, status = 200) =>
    request(
      url,
      {
        message: '交稿',
        key: randomUUID(),
        target: 'codex',
        optionKey: members[0].key,
        revision: 1,
        ...extra,
      },
      status
    )
  const result = await send({ relay: { extended: true, members, limit: 2, reviewer: 'dsh' } })
  assert.equal(result.messages.at(-1).relay.kind, 'reviewed')
  assert.ok(calls[1].includes(draft))
  assert.doesNotMatch(calls[1], /私人职责/)
  await send({ attachment: { name: '.env', text: 'private' } }, 400)
  const view = await send({ attachment: { name: 'main.ts', text: 'exampleContent' } })
  assert.match(calls[2], /exampleContent/)
  assert.match(calls[2], /私人职责/)
  assert.ok(!JSON.stringify(view.messages).includes('exampleContent'))
  await send({})
  assert.doesNotMatch(calls[3], /exampleContent/)
  const direct = (
    await request(index, { action: 'create', title: 'fresh', members: [members[0]], kind: 'direct' })
  ).channel
  const ask = (message: string, fresh = false) =>
    request(`${index}/${direct.id}/room`, {
      key: randomUUID(),
      target: 'codex',
      optionKey: members[0].key,
      revision: 1,
      message,
      fresh,
    })
  answers.push('responseA', 'responseB', 'responseC')
  await ask('onlyInA')
  await ask('onlyInB', true)
  await ask('onlyInC')
  assert.doesNotMatch(calls[5], /onlyInA|responseA/)
  assert.match(calls[6], /onlyInA/)
})

test('lean review requires complete text-only permissions and never changes visual or tool runs', async () => {
  const { leanReview } = await import('./drivers/antigravity/agent.mts')
  const plain = { kind: 'review', effectivePermissions: { exec: 'none', toolClasses: [] } }
  assert.equal(leanReview(plain), true)
  for (const extra of [
    { kind: 'execution' },
    { kind: 'visual_review' },
    { images: ['file'] },
    { orchestrationMcp: {} },
    { effectivePermissions: undefined },
    { effectivePermissions: { exec: 'none', toolClasses: ['read'] } },
  ]) {
    assert.ok(!leanReview({ ...plain, ...extra }))
  }
})

test('dead round is closed once without dispatch, live lease is respected and calls remain unknown', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT);')
  const { installLedger } = await import('./ledger.mts')
  const { createRoom } = await import('./room.mts')
  installLedger(db)
  installRoom(db)
  installChannels(db)
  assert.equal(required(db.prepare('pragma user_version').get(), 'get').user_version, 1)
  db.exec("INSERT INTO core_channels VALUES('c','group','group',1,'','')")
  db.prepare('INSERT INTO channel_rounds VALUES(?,?,?,?,?,?)').run(
    'root',
    'c',
    123,
    null,
    4,
    JSON.stringify({ kind: 'incomplete', candidate: 'draft' })
  )
  const room = createRoom()
  room.recover(db, { acquire: () => assert.fail('Unexpected lease'), active: () => true })
  assert.equal(required(db.prepare('SELECT count(*) n FROM core_room').get(), 'get').n, 0)
  for (let i = 0; i < 2; i++)
    room.recover(db, { acquire: () => assert.fail('Unexpected lease'), active: () => false })
  assert.equal(required(db.prepare('SELECT count(*) n FROM core_room').get(), 'get').n, 1)
  assert.equal(required(db.prepare('SELECT quote FROM core_room').get(), 'get').quote, 'draft')
  db.exec("DELETE FROM core_channels WHERE id='c'")
  assert.equal(required(db.prepare('SELECT count(*) n FROM core_room').get(), 'get').n, 0)
  db.close()
})

test('attachment is scoped to the explicit turn and removed after model return', async (t) => {
  const { readFileSync, existsSync } = await import('node:fs')
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  let file: string | undefined, received: string | undefined
  const localAgents = ['codex', 'dsh'].map((agentId) => ({
    agentId,
    modelId: agentId,
    capabilities: { tags: ['text'], inputTypes: agentId === 'codex' ? ['text', 'image'] : ['text'] },
    async run({ images }: { images: string[] }) {
      file = images[0]
      received = readFileSync(file, 'base64')
      return { status: 'succeeded', summary: 'image', usage: { input: 1, output: 1 } }
    },
  }))
  const { request } = await fixture(t, undefined, { localAgents })
  const members = (await request(index)).people.map((p: { id: string; defaultKey: string }) => ({
    id: p.id,
    key: p.defaultKey,
  }))
  const { channel } = await request(index, { action: 'create', title: 'image', members, kind: 'group' })
  const send = (target: string, status = 200) =>
    request(
      `${index}/${channel.id}/room`,
      {
        key: randomUUID(),
        target,
        revision: 1,
        optionKey: members.find((m: { id: string }) => m.id === target).key,
        message: '看图',
        attachment: { name: 'dot.png', image },
      },
      status
    )
  await send('dsh', 400)
  const result = await send('codex')
  assert.equal(received, image)
  assert(file)
  assert.equal(existsSync(file), false)
  assert.equal(result.channel.usage.calls, 1)
  assert.ok(!JSON.stringify(result).includes(image))
})

test('channel driver extension binds a host adapter without client routing tables', async () => {
  const { bindMember } = await import('./drivers/channelMembers.mts')
  const { standardDriver } = await import('./drivers/modelDrivers.mts')
  const agent = {
    agentId: 'example-cli',
    modelId: 'demo-1',
    run: async ({ reasoningEffort }: AgentRun) => ({ reasoningEffort }),
  }
  assert.equal(channelDirectory([agent]).people.length, 0)
  const custom = channelDirectory(
    [agent],
    [
      {
        id: agent.agentId,
        member: 'example',
        name: '示例',
        avatar: 'icon',
        label: 'Example',
        effort: 'medium',
        levels: ['low'],
        relay: true,
        driver: (agent, entry) => ({ ...standardDriver(agent, entry), modelLabel: '测试模型' }),
      },
    ]
  )
  const [person] = custom.people
  assert.equal(person.name, '示例')
  assert.equal(person.options.length, 2)
  assert.equal(person.options[0].modelLabel, '测试模型')
  assert.equal(person.options[0].canRelay, true)
  assert(person.defaultKey)
  const selected = await bindMember(custom, { id: person.id, key: person.defaultKey }).run({
    prompt: '',
    bindAccount: () => true,
    signal: new AbortController().signal,
    reasoningEffort: 'max',
  })
  assert('reasoningEffort' in selected)
  assert.equal(selected.reasoningEffort, 'medium')
  assert.throws(() => bindMember(custom, { id: 'other', key: required(person.defaultKey, 'default key') }))
})

test('group window is explicit, bounded, isolated and excludes notes, threads and attachment payloads', async (t) => {
  const calls: { history?: string[][] }[] = []
  const localAgents = ['codex', 'dsh'].map((agentId) => ({
    agentId,
    modelId: 'demo',
    async run({ prompt }: { prompt: string }) {
      calls.push(JSON.parse(required(prompt.split('\n').at(-1), 'payload')))
      return { status: 'succeeded', summary: `reply ${calls.length}`, usage: { input: 1, output: 1 } }
    },
  }))
  const { request } = await fixture(t, null, { localAgents })
  const { people } = await request(index)
  const members = people.map((person: { id: string; defaultKey: string }) => ({
    id: person.id,
    key: required(person.defaultKey, 'default key'),
  }))
  const create = async (title: string) =>
    (await request(index, { action: 'create', kind: 'group', title, members })).channel.id
  const url = (id: string) => `${index}/${id}/room`
  const id = await create('group')
  const ask = (message: string, extra = {}, channel = id, member = members[0]) =>
    request(url(channel), {
      key: randomUUID(),
      revision: 1,
      message,
      target: member.id,
      optionKey: member.key,
      ...extra,
    })
  await ask('other-channel', {}, await create('other'))
  for (let count = 0; count < 14; count++) await ask(`early-${count}`)
  await ask('current', { attachment: { name: 'demo.ts', text: 'file-payload' } })
  const root = randomUUID()
  await request(url(id), { key: root, revision: 1, message: 'local-only' })
  await ask('thread-only', { thread: root })
  await ask('follow', { groupHistory: true }, id, members[1])
  const history = required(calls.at(-1)?.history, 'history')
  assert.equal(history.length, 24)
  assert.match(JSON.stringify(history), /current/)
  assert.doesNotMatch(JSON.stringify(history), /other-channel|early-0|local-only|thread-only|file-payload/)
  await ask('x'.repeat(2500))
  assert.equal(required(calls.at(-1), 'call').history, undefined)
  await ask('with limit', { groupHistory: true })
  assert.ok(
    required(calls.at(-1)?.history, 'history').reduce(
      (sum: number, row: string[]) => sum + row[1].length,
      0
    ) <= 32000
  )
  await ask('fresh', { fresh: true, groupHistory: true })
  assert.equal(required(calls.at(-1), 'call').history, undefined)
})

test('linked project reader uses the task root, protects hidden files, rejects unrelated rooms and never dispatches', async (t) => {
  const { writeFile, readFile } = await import('node:fs/promises')
  const path = await import('node:path')
  let runs = 0
  const localAgents = [
    {
      agentId: 'codex',
      modelId: 'test',
      capabilities: { tags: ['text'] },
      run() {
        runs++
      },
    },
  ]
  const { input, request } = await fixture(t, null, { localAgents })
  const file = path.join(input.workspacePath, 'example.ts')
  await writeFile(file, 'export const value=42')
  await writeFile(path.join(input.workspacePath, '.env'), 'private')
  const { task } = await request(
    tasks,
    { ...input, project: { strategy: 'single', members: ['codex'], files: ['example.ts'] } },
    201
  )
  const route = `${index}/${task.id}/files`
  const body = { taskId: task.id }
  const { files } = await request(route, body)
  assert.ok(files.includes('example.ts'))
  assert.ok(!files.includes('.env'))
  const reply = await request(route, { ...body, path: 'example.ts' })
  assert.deepEqual(reply, { content: 'export const value=42' })
  for (const relative of ['.env', '../escape.ts', 'C:/other.ts', 'secrets.json', 'a/../b'])
    await request(route, { ...body, path: relative }, 403)
  await request(route, { taskId: 'other', path: 'example.ts' }, 403)
  assert.equal(runs, 0)
  assert.equal(await readFile(file, 'utf8'), reply.content)
})

test('fresh schema never rebuilds room, ledger rollups survive changes, rollback and restart', async () => {
  const { installLedger } = await import('./ledger.mts')
  const { listChannels } = await import('./channels.mts')
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT)')
    installLedger(db)
    installChannels(db)
    db.exec("INSERT INTO core_channels VALUES('scope','title','group',1,'','')")
    const original = db.prepare("SELECT rootpage FROM sqlite_master WHERE name='core_room'").get()
    installChannels(db)
    assert.deepEqual(db.prepare("SELECT rootpage FROM sqlite_master WHERE name='core_room'").get(), original)
    assert.equal(
      required(
        db
          .prepare("SELECT [notnull] required FROM pragma_table_info('core_room') WHERE name='channel_id'")
          .get(),
        'get'
      ).required,
      1
    )
    db.prepare(
      "INSERT INTO core_ledger(invocation_id,agent_id,provider,model,phase,snapshot,updated_at) VALUES('chat-1','demo','test','m','pending_usage',?,'')"
    ).run(JSON.stringify({ channelId: 'scope', kind: 'consultation' }))
    const usage = () => listChannels(db)[0].usage
    assert.deepEqual(usage(), { calls: 1, tokens: 0, unknown: 1, missing: 1 })
    db.exec("UPDATE core_ledger SET phase='usage_recorded',input_tokens=10,output_tokens=3")
    assert.equal(usage().tokens, 13)
    db.exec("BEGIN;UPDATE core_ledger SET phase='released'")
    assert.equal(usage().calls, 0)
    db.exec('ROLLBACK')
    installChannels(db)
    assert.equal(usage().tokens, 13)
    db.exec('DELETE FROM core_ledger')
    assert.equal(usage().calls, 0)
  } finally {
    db.close()
  }
})

test('group preferences, unsent drafts and task-free read-only bindings survive a database restart', async (t) => {
  const { writeFile } = await import('node:fs/promises')
  const path = await import('node:path')
  const { input, request, restart } = await fixture(t, null, {
    localAgents: [
      {
        agentId: 'codex',
        modelId: 'demo',
        run() {
          throw Error('must not dispatch')
        },
      },
    ],
  })
  const { people } = await request(index)
  const members = people.map((member: { id: string; defaultKey: string }) => ({
    id: member.id,
    key: member.defaultKey,
  }))
  const create = async (title: string) =>
    (await request(index, { action: 'create', kind: 'group', members, title })).channel.id
  const group = await create('one')
  const second = await create('two')
  const prefix = `${index}/${group}`
  const save = (body: unknown) => request(`${prefix}/preferences`, required(body, 'body'))
  await writeFile(path.join(input.workspacePath, 'demo.ts'), 'const x=42')
  await writeFile(path.join(input.workspacePath, '.env'), 'private')
  await save({ action: 'pin', value: true })
  await save({ action: 'history', value: false })
  await save({ action: 'draft', thread: '', value: { text: 'private unsent text', revision: 1 } })
  const prefs = (await save({ action: 'project', path: input.workspacePath })).channel.preferences
  const binding = prefs.project.id
  await restart()
  const listing = await request(index)
  assert(!JSON.stringify(listing).includes('private unsent text'))
  const original = listing.channels.find((entry: { id: string }) => entry.id === group)
  assert.deepEqual(original.tasks, [])
  assert.deepEqual(original.preferences, prefs)
  assert(prefs.pin > 0)
  assert.equal(prefs.history, false)
  assert.equal((await save({ action: 'draft', thread: '' })).draft.text, 'private unsent text')
  assert.equal((await request(`${prefix}/files`, { binding, path: 'demo.ts' })).content, 'const x=42')
  for (const filename of ['.env', '../other', 'secrets.json'])
    await request(`${prefix}/files`, { binding, path: filename }, 403)
  await request(`${index}/${second}/files`, { binding, path: 'demo.ts' }, 403)
  await save({ action: 'project', path: null })
  await request(`${prefix}/files`, { binding, path: 'demo.ts' }, 403)
  await save({ action: 'draft', thread: '', value: null })
  assert.equal((await save({ action: 'draft', thread: '' })).draft, null)
})

test('channel onboarding only reports presence and missing field names', async (t) => {
  const { request } = await fixture(t, null, {})
  const route = `${index}/detect`
  await request(route, { id: 'arbitrary-program' }, 400)
  for (const id of ['claude', 'opencode', 'kimi']) {
    const { result } = await request(route, { id })
    assert.equal(typeof result, 'string')
    assert.doesNotMatch(result, /Users|AppData|home\//)
  }
})
