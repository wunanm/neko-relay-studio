import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createOrchestrationApi } from '../../backend/src/orchestration/api.mts'
import { createCatTeam } from '../../backend/src/orchestration/drivers/antigravity/agent.mts'
import { tcpPort } from '../../backend/src/tcpPort.mts'
import { memberCenter } from '../memberCenter.mts'

test('Antigravity shares one connection check without losing per-tier availability or other providers', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-connection-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let refreshes = 0,
    offline = false
  const cats = createCatTeam({
    detect: async () => ({ neko: true }),
    models: async () => {
      if (offline) throw Error('offline')
      return [{ id: 'neko:gemini-4-carbon-medium' }]
    },
    quota: async () => ({ text: 'Gemini Models\tWeekly\t56%\nGemini Models\tFive Hour\t84%' }),
  })
  const hub = memberCenter(dir, { isEncryptionAvailable: () => false })
  hub.bind({
    list: () => [...cats.members, { agentId: 'other', providerId: 'local' }],
    apply: () => {},
    refreshCats: async (force) => {
      assert.equal(force, true)
      refreshes++
      await cats.refresh(force)
    },
  })
  const id = 'neko:gemini-4-carbon-medium'
  const invoke = async (data: { action: string; id?: string; enabled?: boolean; allTiers?: boolean }) => {
    const snapshot = await hub.invoke({ id, ...data })
    assert.ok(snapshot && 'members' in snapshot)
    return snapshot.members
  }
  const checked = await invoke({ action: 'test' })
  assert.equal(refreshes, 1)
  assert.equal(checked.find((m) => m.id === id)?.remaining, 56)
  assert.equal(checked.filter((m) => m.status === 'available').length, 1)
  assert.equal(checked.filter((m) => m.reason === 'NEKO_MODEL_UNAVAILABLE').length, cats.members.length - 1)
  offline = true
  assert.ok(
    (await invoke({ action: 'test' }))
      .filter((m) => m.provider === 'antigravity')
      .every((m) => m.status === 'unavailable')
  )
  offline = false
  assert.equal((await invoke({ action: 'test' })).find((m) => m.id === id)?.status, 'available')
  await invoke({ action: 'toggle', id: 'other', enabled: false })
  assert.ok((await invoke({ action: 'toggle', enabled: false, allTiers: true })).every((m) => !m.enabled))
  assert.deepEqual(
    (await invoke({ action: 'toggle', enabled: true })).filter((m) => m.enabled).map((m) => m.id),
    [id]
  )
  const all = await invoke({ action: 'toggle', enabled: true, allTiers: true })
  assert.deepEqual(
    all.filter((m) => !m.enabled).map((m) => m.id),
    ['other']
  )
})

test('接入中心只验证模型目录，授权与任务绑定，更换地址后旧成员不能继续调用', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'neko-members-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  // Exercise vault round-tripping without requiring an Electron app or an account.
  const vault = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString(),
  }
  const token = 'test-credential'
  let completions = 0
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end()
    res.setHeader('content-type', 'application/json')
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'fixture' }] }))
    for await (const chunk of req) void chunk
    completions++
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  let members: import('../../backend/src/orchestration/drivers/runtime.mts').Driver[] = []
  function load() {
    const center = memberCenter(folder, vault)
    center.bind({
      list: () => members,
      apply: ({ custom }) => {
        members = custom
      },
    })
    return center
  }
  const first = load()
  const base = `http://127.0.0.1:${tcpPort(server)}/v1`
  const input = { action: 'save', name: '测试', model: 'fixture', base, key: token }
  const view = await first.invoke(input)
  assert.ok(view && 'members' in view)
  assert.ok(!JSON.stringify(view).includes(token))
  assert.ok(!(await readFile(first.file, 'utf8')).includes(token))
  const second = load()
  const id = view.members[0].id
  const tested = await second.invoke({ action: 'test', id })
  assert.ok(tested && 'members' in tested)
  assert.equal(tested.members[0].status, 'available')
  assert.equal(completions, 0)
  const task = { singleAgent: id, command: 'test', idempotencyKey: 'once' }
  await second.invoke({ action: 'permit', task })
  assert.equal(second.consume({ ...task, command: 'other' }), false)
  assert.equal(second.consume(task), true)
  assert.equal(second.consume(task), false)
  const binding = 'b'.repeat(64)
  await second.invoke({ action: 'permit', task, bindings: [binding] })
  assert.equal(second.consume(task, ['a'.repeat(64)]), false)
  assert.equal(second.consume(task, [binding]), false)
  await second.invoke({ action: 'permit', task, bindings: [binding] })
  assert.equal(second.consume(task, [binding]), true)
  await second.invoke({ action: 'permit', task })
  const old = members[0]
  const run = old.run
  assert(run)
  const request = { bindAccount: () => true, prompt: 'test', signal: new AbortController().signal }
  const result = await run(request)
  assert('summary' in result)
  assert.equal(result.summary, 'ok')
  await assert.rejects(second.invoke({ ...input, id, base: `${base}/next`, key: '' }), /重新输入/)
  await second.invoke({ ...input, id, base: `${base}/next` })
  assert.notEqual(members[0].agentId, id)
  assert.equal(second.consume(task), false)
  const stale = await run(request)
  assert('status' in stale)
  assert.equal(stale.status, 'not_started')
  assert.equal(completions, 1)
})

test('自定义 API 仅从频道咨询，受卡片授权、用量结算及成员撤权约束', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'neko-chat-'))
  let host: ReturnType<typeof createOrchestrationApi>
  t.after(async () => {
    await host?.close()
    await rm(folder, { recursive: true, force: true, maxRetries: 3 })
  })
  const received: Array<{ model: string; messages: { content: string }[] }> = []
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    const body = JSON.parse(data)
    received.push(body)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        choices: [{ message: { content: '已收到' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 31, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 5 } },
      })
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const api = memberCenter(folder, { isEncryptionAvailable: () => false })
  let entries: import('../../backend/src/orchestration/drivers/runtime.mts').Driver[] = []
  api.bind({
    list: () => entries,
    apply: ({ custom }) => {
      entries = custom
    },
  })
  const base = `http://127.0.0.1:${tcpPort(server)}/v1`
  const saved = await api.invoke({ action: 'save', name: '本地测试', model: 'fixture', base, key: '' })
  assert.ok(saved && 'members' in saved)
  const {
    members: [{ id }],
  } = saved
  for (const action of ['chat', 'cancelChat']) {
    await assert.rejects(
      api.invoke(
        Object.assign({ action, id }, { request: randomUUID(), prompt: '{"message":"禁止绕过频道"}' })
      ),
      /不支持的接入中心操作/
    )
  }
  assert.equal(received.length, 0)
  let authorized = false
  host = createOrchestrationApi({
    dataFile: path.join(folder, 'tasks.json'),
    env: {},
    memberHub: api,
    broadcast() {},
    cardsAllowed: async () => authorized,
  })
  assert.equal('memberChat' in host, false)
  assert.equal('beginConsultation' in host, false)
  const channels = '/api/orchestration/channels'
  const { people } = (await host.handle('GET', `${channels}/local`)).body
  assert(Array.isArray(people))
  const key = people.find((person) => person.id === id).defaultKey
  const { channel } = (
    await host.handle('POST', channels, {
      action: 'create',
      kind: 'group',
      title: '本地兼容测试',
      members: [{ id, key }],
    })
  ).body
  assert(channel && typeof channel === 'object' && 'id' in channel && 'revision' in channel)
  const send = (message: string, cards: boolean) =>
    host.handle('POST', `${channels}/${channel.id}/room`, {
      key: randomUUID(),
      target: id,
      optionKey: key,
      revision: channel.revision,
      message,
      cards,
    })
  const rounds = [
    [true, false, false, '对比两种方案'],
    [false, true, false, '对比两种方案'],
    [true, true, false, '你好'],
    [true, true, true, '对比两种方案'],
    [true, false, false, '对比两种方案'],
  ] as const
  for (const [cards, granted, enabled, message] of rounds) {
    authorized = granted
    const { status, body } = await send(message, cards)
    assert.equal(status, 200, JSON.stringify(body))
    assert(Array.isArray(body.messages) && Array.isArray(body.receipts))
    const reply = body.messages.at(-1)
    assert.equal(!!reply.cards, enabled)
    assert.equal(reply.text, '已收到')
    const receipt = body.receipts.find((entry) => entry.messageId === reply.quote)
    assert.equal(receipt.agentId, id)
    assert.equal(receipt.phase, 'usage_recorded')
    assert.equal(receipt.input, 31)
    assert.equal(receipt.output, 8)
    const sent = received.at(-1)
    assert(sent)
    assert.equal(sent.model, 'fixture')
    assert.equal(sent.messages.length, 1)
    const content = sent.messages[0].content
    assert.equal(content.includes('<neko-openui>'), enabled)
    assert.equal(JSON.parse(content.split('\n').at(-1) ?? '').message, message)
  }
  assert.equal(received.length, rounds.length)
  assert.equal((await send('x'.repeat(32001), true)).status, 400)
  await api.invoke({ action: 'toggle', id, enabled: false })
  assert.equal((await send('已撤权', true)).status, 409)
  assert.equal(received.length, rounds.length)
})
