import type { RoomFrame, Snapshot } from '../../../frontend/src/phone/types.ts'
import { phoneFrame } from '../../../packages/protocol/phone.mts'
import type { AgentRun, FixtureRequest, JobRecord } from '../contracts.mjs'
import { required } from '../required.mts'
import { tcpPort } from '../tcpPort.mts'

type MobileReply = Partial<Snapshot> & {
  challenge?: string
  check?: string
  proof?: string
  cookie?: string
  id?: string
}
type PhoneFrame = { event: string; id: string; data: RoomFrame }
type Connection = {
  frames: PhoneFrame[]
  close: () => void
  closed: Promise<boolean>
  next: (filter?: (frame: PhoneFrame) => boolean | undefined) => Promise<PhoneFrame>
}

import assert from 'node:assert/strict'
import { randomUUID, webcrypto } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { phoneTls } from '../../../desktop/phoneTls.mts'
import { eventParser } from '../../../frontend/src/phone/phoneStream.ts'
import { createRelayServer } from '../server.mts'
import { tasks, waitFor } from './fixture.mts'
import { type RememberedPhone, trustedPhones } from './trustedPhones.mts'

const address = '127.0.0.1'
async function setup(t: import('node:test').TestContext, withChat = false, stable = false) {
  const calls: unknown[] = [],
    prompts: string[] = []
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), 'neko-phone-'))
  let now = Date.now(),
    ca: string | Buffer
  let available = true,
    failWrite = false
  let records: RememberedPhone[] = []
  const phone = {
    ...(stable && {
      trusted: trustedPhones({
        read: () => records,
        write: (next) => {
          if (failWrite) throw Error('Simulated storage failure')
          records = next
        },
        now: () => now,
      }),
    }),
    now: () => now,
    addresses: () => (available ? [{ address, name: 'test' }] : []),
    tls: async (ip: string) => {
      const pair = await phoneTls(ip)
      ca = pair.cert
      return pair
    },
  }
  const server = await createRelayServer({
    port: 0,
    env: {},
    dataFile: path.join(workspacePath, 'tasks.json'),
    seedDemo: false,
    orchestration: {
      phone,
      localAgents: [
        ...(withChat ? testTeam(calls, prompts) : []),
        {
          agentId: 'one',
          modelId: 'local',
          capabilities: { tags: ['text'] },
          health: { status: 'available' },
          run: async () => ({
            status: 'succeeded',
            summary: '<<<FILE: home.mjs>>>\nexport default 2;\n<<<END_FILE>>>',
            usage: { input: 15, cached: 9, output: 6 },
          }),
        },
      ],
    },
  })
  t.after(async () => {
    await server.shutdown()
    await rm(workspacePath, { recursive: true, force: true })
  })
  const desk = server.desktopPhone
  assert.equal((await required(desk, 'desk')({ action: 'status' })).url, undefined)
  async function request(route: string, body?: object) {
    const r = await fetch(
      `http://127.0.0.1:${tcpPort(server)}/api/${route}`,
      body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    )
    assert.ok(r.ok)
    return r.json()
  }
  const file = path.join(workspacePath, 'home.mjs')
  await writeFile(file, 'export default 1;')
  const { task } = await request(tasks, {
    workspacePath,
    idempotencyKey: 'a',
    command: '修改首页',
    title: '首页',
    mode: 'custom',
    project: { strategy: 'single', files: ['home.mjs'], members: ['one'] },
  })
  const chat = withChat ? await makeGroups(request) : undefined
  const link = await required(
    desk,
    'desk'
  )({
    action: 'start',
    address,
    hours: 1,
    remember: stable,
    task: withChat && !stable ? undefined : task.id,
    channels: chat ? [chat.group.id, chat.direct.id] : [],
  })
  const post = (url: string, data = {}, status = 200, auth = {}) =>
    new Promise<MobileReply>((resolve, reject) => {
      const req = https.request(
        link.url + url,
        {
          ca,
          agent: false,
          method: 'POST',
          headers: { Origin: link.url, 'Content-Type': 'application/json', ...auth },
        },
        (res) => {
          let str = ''
          res.on('data', (c) => {
            str += c
          })
          res.on('end', () => {
            try {
              assert.equal(res.statusCode, status, `${url} ${str.slice(0, 120)}`)
              assert.equal(res.headers['cache-control'], 'no-store')
              const cookie = res.headers['set-cookie']?.[0]
              resolve({ ...JSON.parse(str), cookie })
            } catch (e) {
              reject(e)
            }
          })
        }
      )
      req.on('error', reject)
      req.end(JSON.stringify(data))
    })
  async function pair(
    rights: Partial<import('../../../frontend/src/types/phone.js').PhoneRights>,
    code = link.code
  ) {
    const { check, proof, cookie } = await post('/pair', { code })
    assert.match(required(cookie, 'cookie'), /Secure; HttpOnly; SameSite=Strict/)
    const send = (url: string, data?: object, status?: number) =>
      post(url, data, status, { Cookie: required(cookie, 'cookie').split(';')[0], 'X-Neko-Device': proof })
    const pending = await send('/sync')
    assert.equal(pending.check, check)
    assert.equal(pending.task, undefined)
    await post('/sync', {}, 401, { Cookie: required(cookie, 'cookie').split(';')[0] })
    const { id } = required(
      required((await required(desk, 'desk')({ action: 'status' })).devices, 'value').find(
        (d) => d.check === check
      ),
      'paired phone'
    )
    assert(id && check)
    await required(
      desk,
      'desk'
    )({
      action: 'allow',
      id,
      check,
      chat: false,
      approve: false,
      amend: false,
      write: false,
      member: null,
      ...rights,
    })
    const events = (channelId: string, last = '') =>
      subscribe(t, required(link.url, 'phone url'), ca, channelId, {
        'Last-Event-ID': last,
        Cookie: required(cookie, 'cookie').split(';')[0],
        'X-Neko-Device': proof,
      })
    return { send, id, events }
  }
  return {
    link,
    chat,
    calls,
    prompts,
    desk,
    task,
    post,
    pair,
    file,
    workspacePath,
    request,
    setNetwork(active: boolean) {
      available = active
    },
    storageFailure(active: boolean) {
      failWrite = active
    },
    advance: (n: number) => {
      now += n
    },
  }
}

test('remembered TLS session restores only opted-in chat and plan approval and revocation invalidates proof', async (t) => {
  const { link, desk, task, post, request, file, storageFailure } = await setup(t, true, true)
  const host = required(desk, 'desk')
  const kp = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ])
  const key = Buffer.from(await webcrypto.subtle.exportKey('spki', kp.publicKey)).toString('base64')
  const first = await post('/pair', { code: link.code, key })
  const id = required((await host({ action: 'status' })).devices, 'devices')[0].id
  const allow = {
    action: 'allow' as const,
    id,
    check: required(first.check, 'PIN'),
    chat: true,
    approve: true,
    write: true,
    member: 'one',
    amend: true,
    rememberAccess: true,
  }
  await assert.rejects(host(allow), /记住手机/)
  await host({ ...allow, remember: true })
  async function reconnect(status = 200) {
    const challenge = required((await post('/challenge')).challenge, 'nonce')
    const signature = Buffer.from(
      await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, Buffer.from(challenge))
    ).toString('base64')
    return post(
      '/pair',
      { challenge, signature, key, write: true, amend: true, member: 'one', subnetPrefix: '10.0.1.0/24' },
      status
    )
  }
  const auth = (reply: MobileReply) => ({
    Cookie: required(reply.cookie, 'cookie').split(';')[0],
    'X-Neko-Device': reply.proof,
  })
  const session = auth(await reconnect())
  await post('/sync', {}, 401, auth(first))
  await assert.rejects(host({ action: 'revoke', id }), /未撤销授权.*忘记已配对手机/)
  assert.equal((await host({ action: 'status' })).remembered, 1)
  const view = await post('/sync', {}, 200, session)
  assert.deepEqual(view.rights, {
    chat: true,
    approve: true,
    planOnly: true,
    write: false,
    amend: false,
    member: null,
  })
  const device = required((await host({ action: 'status' })).devices, 'devices')[0]
  assert.equal(device.resumed, true)
  assert.equal(device.subnetPrefix, '127.0.0.1/32')
  const command = (record: JobRecord, gate: 'plan' | 'merge') => ({
    nonce: randomUUID(),
    id: record.id,
    gate,
    version: record.orchestration.planVersion,
    digest: gate === 'plan' ? record.orchestration.planHash : record.orchestration.subjectHash,
    updatedAt: record.updatedAt,
    decision: 'approve',
  })
  await post('/request', { nonce: randomUUID(), command: 'new' }, 403, session)
  await post('/amend', { nonce: randomUUID(), id: task.id, note: 'more' }, 403, session)
  await post('/approve', command(task, 'plan'), 200, session)
  const result = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
  const candidate = await post('/sync', {}, 200, session)
  assert.match(candidate.task?.gate?.reason ?? '', /重连仅恢复计划审批/)
  await post('/approve', command(result, 'merge'), 403, session)
  await post('/approve', { ...command(result, 'merge'), decision: 'reject' }, 403, session)
  assert.equal(await readFile(file, 'utf8'), 'export default 1;')
  storageFailure(true)
  await assert.rejects(host({ action: 'revoke', id: device.id }), /暂停自动重连.*重启后旧授权.*清除授权记录/)
  await post('/sync', {}, 401, session)
  storageFailure(false)
  assert.equal((await host({ action: 'status' })).trustError, true)
  await reconnect(403)
  assert.equal((await host({ action: 'forgetPhones' })).remembered, 0)
  await reconnect(403)
})

test('temporary PIN pairing replaces prior approvals and cannot restore them after revoke or leave', async (t) => {
  const { link, desk, post, task, advance, setNetwork } = await setup(t, false, true)
  const host = required(desk, 'desk')
  const keyPair = async () => {
    const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
      'sign',
      'verify',
    ])
    const key = Buffer.from(await webcrypto.subtle.exportKey('spki', pair.publicKey)).toString('base64')
    return {
      key,
      proof: async () => {
        const challenge = required((await post('/challenge')).challenge, 'challenge')
        const signature = Buffer.from(
          await webcrypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            pair.privateKey,
            Buffer.from(challenge)
          )
        ).toString('base64')
        return { key, challenge, signature }
      },
    }
  }
  const original = await keyPair(),
    other = await keyPair()
  async function restart() {
    await host({ action: 'stop' })
    const started = await host({ action: 'start', address, hours: 1, remember: true, task: task.id })
    assert.equal(started.url, link.url)
    return started.code
  }
  async function pin(code: typeof link.code, key: string, remember = false) {
    const pair = await post('/pair', { code, key, identity: 'not-a-trusted-id' })
    const check = required(pair.check, 'check')
    const { id } = required(
      (await host({ action: 'status' })).devices?.find((d) => d.check === check),
      'pending device'
    )
    const status = await host({
      action: 'allow',
      id,
      check,
      remember,
      rememberAccess: remember,
      approve: remember,
      chat: false,
      write: remember,
      member: null,
      amend: false,
    })
    const auth = { Cookie: required(pair.cookie, 'cookie').split(';')[0], 'X-Neko-Device': pair.proof }
    return { id, auth, status }
  }
  for (const exit of ['revoke', 'leave']) {
    assert.equal((await pin(await restart(), original.key, true)).status.remembered, 1)
    const second = await pin(await restart(), other.key)
    assert.equal(second.status.remembered, 1)
    const restored = await post('/pair', await original.proof())
    const active = await post('/sync', {}, 200, {
      Cookie: required(restored.cookie, 'cookie').split(';')[0],
      'X-Neko-Device': restored.proof,
    })
    assert.equal(active.rights?.approve, true)
    const code = await restart()
    const stale = await original.proof()
    const temporary = await pin(code, original.key)
    assert.equal(temporary.status.remembered, 0)
    assert.equal((await post('/sync', {}, 200, temporary.auth)).rights?.approve, false)
    if (exit === 'revoke') await host({ action: 'revoke', id: temporary.id })
    else await post('/leave', {}, 200, temporary.auth)
    await post('/sync', {}, 401, temporary.auth)
    await post('/pair', stale, 403)
    await post('/pair', await original.proof(), 403)
  }
  await pin(await restart(), original.key, true)
  advance(7 * 86400000 - 5000)
  await restart()
  const resume = async () => {
    const { cookie, proof } = await post('/pair', await original.proof())
    return { Cookie: required(cookie, 'cookie').split(';')[0], 'X-Neko-Device': proof }
  }
  const online = await resume()
  assert.equal((await post('/sync', {}, 200, online)).rights?.approve, true)
  const staleId = required((await host({ action: 'status' })).devices, 'devices')[0].id
  setNetwork(false)
  await post('/sync', {}, 401, online)
  await assert.rejects(host({ action: 'revoke', id: staleId }), /未撤销授权/)
  setNetwork(true)
  const expiring = await resume()
  assert.equal((await post('/sync', {}, 200, expiring)).rights?.approve, true)
  advance(5000)
  await post('/sync', {}, 401, expiring)
  assert.equal((await post('/sync', {}, 200, await resume())).rights?.approve, false)
})

test('默认关闭，单次配对、来源、只读、过期及撤销隔离', async (t) => {
  const { link, desk, post, task, pair, advance } = await setup(t)
  await post('/pair', { code: link.code }, 403, { Origin: 'https://invalid.test' })
  await post('/api/terminal', {}, 404)
  const { send, id } = await pair({})
  await post('/pair', { code: link.code }, 410)
  const view = await send('/sync')
  assert.equal(required(view.task, 'view.task').id, task.id)
  assert.doesNotMatch(JSON.stringify(view), /workspacePath|credential|connectionId|accountKey/)
  await send('/request', { command: 'test', nonce: randomUUID() }, 403)
  await send('/approve', { id: task.id, nonce: randomUUID() }, 403)
  await required(desk, 'desk')({ action: 'revoke', id })
  await send('/sync', {}, 401)
  const next = await required(desk, 'desk')({ action: 'renew' })
  advance(181000)
  await post('/pair', { code: next.code }, 410)
  await required(desk, 'desk')({ action: 'renew' })
  for (let i = 0; i < 5; i++) await post('/pair', { code: '000000' }, i === 4 ? 429 : 403)
  const rotated = await required(desk, 'desk')({ action: 'renew' })
  assert.equal(rotated.cooldown, 0)
  await post('/pair', { code: rotated.code }, 429)
  advance(61000)
  const again = await required(desk, 'desk')({ action: 'renew' })
  await pair({}, again.code)
  advance(3600000)
  assert.equal((await required(desk, 'desk')({ action: 'status' })).url, undefined)
})

test('新需求锁定工作区与成员，审批锁定任务及版本，文件交付单独授权', async (t) => {
  const { desk, task, request, file, pair, workspacePath } = await setup(t)
  const { send } = await pair({ approve: true, member: 'one' })
  const input = {
    nonce: randomUUID(),
    command: '说明改动',
    workspacePath: 'C:/',
    mode: 'smart',
    singleAgent: 'other',
    approvalPolicy: { plan: 'auto' },
  }
  const { id } = await send('/request', input)
  assert.equal((await send('/request', input)).id, id)
  const created = (await request(`${tasks}/${id}`)).task
  assert.equal(created.workspacePath, workspacePath)
  assert.equal(created.orchestration.status, 'awaiting_approval')
  assert.deepEqual(created.orchestration.selection.candidates, ['one'])
  const approve = (task: JobRecord, gate = 'plan') => ({
    nonce: randomUUID(),
    gate,
    decision: 'approve',
    id: task.id,
    updatedAt: task.updatedAt,
    version: task.orchestration.planVersion,
    digest: gate === 'plan' ? task.orchestration.planHash : task.orchestration.subjectHash,
  })
  await send('/approve', { ...approve(task), updatedAt: 'old' }, 409)
  await send('/approve', { ...approve(task), id: 'unshared' }, 403)
  await send('/approve', { ...approve(task), version: 99 }, 409)
  await send('/approve', { ...approve(task), digest: 'old' }, 409)
  await send('/approve', approve(task))
  const result = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
  const view = (await send('/sync')).task
  assert.equal(required(view, 'view').files[0].before, 'export default 1;')
  assert.equal(required(view, 'view').usage[2], 9)
  await send('/approve', approve(result, 'merge'), 403)
  assert.equal(await readFile(file, 'utf8'), 'export default 1;')
  const writer = await pair(
    { approve: true, write: true },
    (await required(desk, 'desk')({ action: 'renew' })).code
  )
  await writer.send('/approve', approve(created), 403)
  await writer.send('/approve', { ...approve(result, 'merge'), digest: task.orchestration.planHash }, 409)
  assert.equal(required(required(view, 'view').gate, 'view.gate').digest, result.orchestration.subjectHash)
  await writer.send('/approve', approve(result, 'merge'))
  assert.match(await readFile(file, 'utf8'), /export default 2/)
  assert.equal(required((await send('/sync')).task, 'value').status, 'completed')
  await send('/approve', { ...approve(created), decision: 'reject' })
  const rejected = await request(`${tasks}/${id}`)
  assert.match(rejected.task.orchestration.approvals.at(-1).approvedBy, /^phone:/)
  await required(desk, 'desk')({ action: 'stop' })
  await assert.rejects(send('/sync'))
})

function subscribe(
  t: import('node:test').TestContext,
  origin: string,
  ca: string | Buffer,
  channelId: string,
  auth: { 'Last-Event-ID': string; Cookie: string; 'X-Neko-Device': string | undefined }
) {
  return new Promise<Connection>((resolve, reject) => {
    const req = https.request(
      `${origin}/events`,
      {
        ca,
        agent: false,
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', ...auth },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          reject(Error(`HTTP ${res.statusCode}`))
          return
        }
        res.setEncoding('utf8')
        const frames: PhoneFrame[] = []
        res.on(
          'data',
          eventParser((event, id, data) =>
            frames.push({ event, id, data: event === 'sync' ? {} : phoneFrame.parse(data) })
          )
        )
        const close = () => res.destroy()
        t.after(() => {
          close()
        })
        const closed = new Promise<boolean>((done) => res.once('close', () => done(true)))
        resolve({
          frames,
          close,
          closed,
          async next(filter = (frame) => frame.event === 'message') {
            for (let count = 0; count < 250; count++) {
              const frame = frames.find(filter)
              if (frame) return frame
              await new Promise((done) => setTimeout(done, 20))
            }
            assert.fail(`No matching event: ${JSON.stringify(frames).slice(-600)}`)
          },
        })
      }
    )
    req.on('error', reject)
    req.end(JSON.stringify({ channelId }))
  })
}
function testTeam(calls: unknown[], prompts: string[]) {
  return ['codex', 'dsh'].map((agentId) => ({
    agentId,
    modelId: agentId,
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run(req: AgentRun) {
      calls.push(agentId)
      prompts.push(req.prompt)
      const usage = { input: 8, output: 7 }
      if (req.tools?.length) {
        const next = agentId === 'codex'
        const decision = next
          ? { action: 'next', text: '给你核对', to: 'dsh', question: '核对发布顺序', options: [] }
          : { action: 'ask', text: '需要拍板', to: '', question: '先发布哪个版本？', options: ['甲', '乙'] }
        return { status: 'succeeded', summary: JSON.stringify(decision), usage }
      }
      required(req.onDelta, 'req.onDelta')({ type: 'message_delta', textDelta: '收到，喵~' })
      if (req.prompt.includes('请等撤销'))
        await new Promise((done) =>
          req.signal.addEventListener('abort', () => done(undefined), { once: true })
        )
      return { status: 'succeeded', summary: '收到，喵~', usage }
    },
  }))
}
async function makeGroups(request: FixtureRequest) {
  const { people } = await request('orchestration/channels')
  const members = ['codex', 'dsh'].map((id) => ({
    id,
    key: people.find((person: { id: string }) => person.id === id).defaultKey,
  }))
  const create = async (title: string, kind = 'group') =>
    (
      await request('orchestration/channels', {
        action: 'create',
        kind,
        title,
        members: kind === 'direct' ? members.slice(0, 1) : members,
      })
    ).channel
  const direct = await create('私聊', 'direct')
  const hidden = await create('保密')
  const group = await create('发布群')
  const room = `orchestration/channels/${group.id}`
  await request(`${room}/preferences`, { action: 'pin', value: true })
  return { direct, group, hidden, room, members }
}

test('仅共享所选群和私聊，订阅需双凭证和明确范围，默认只读，首帧离线后补增量', async (t) => {
  const { post, chat, pair, desk, request } = await setup(t, true)
  const { send, events, id } = await pair({ approve: true, write: true })
  const view = await send('/sync')
  assert.deepEqual(
    required(view.channels, 'view.channels').map((c) => c.id),
    [required(chat, 'chat').group.id, required(chat, 'chat').direct.id]
  )
  assert.ok(required(required(view.channels, 'view.channels')[0].pin, 'value') > 0)
  assert.deepEqual(
    required(view.channels, 'view.channels').map((channel) => channel.members.map((seat) => seat.avatar)),
    [['gpt', 'fish'], ['gpt']]
  )
  assert.equal(view.task, null)
  assert.deepEqual(view.rights, { chat: false, approve: false, write: false, amend: false, member: null })
  assert.doesNotMatch(
    JSON.stringify(view),
    /保密|workspacePath|accountRef|connectionId|driverId|profile|modelId/
  )
  const channelId = required(chat, 'chat').group.id
  await post('/events', { channelId }, 401)
  await send('/events', { channelId: required(chat, 'chat').hidden.id }, 403)
  await send('/message', { channelId, key: randomUUID() }, 403)
  const stream = await events(channelId)
  const first = await stream.next()
  assert.deepEqual(first.data.snapshot, { activity: [], messages: [] })
  stream.close()
  await stream.closed
  const note = { message: '来自电脑', revision: required(chat, 'chat').group.revision, key: randomUUID() }
  await request(`${required(chat, 'chat').room}/room`, note)
  const back = await events(channelId, first.id)
  const next = await back.next()
  assert.equal(required(next.data.messages, 'next.data.messages')[0].text, note.message)
  assert.doesNotMatch(JSON.stringify(next), /snapshot|receipts|preferences/)
  const other = await events(required(chat, 'chat').direct.id, next.id)
  assert.equal(required(required((await other.next()).data.snapshot, 'value').messages, 'value').length, 0)
  await send('/events', { channelId }, 429)
  await required(desk, 'desk')({ action: 'revoke', id })
  await Promise.all([back.closed, other.closed])
  await send('/sync', {}, 401)
})

test('文字授权隔离私聊，拒绝夹带工具和跨群请求；手机接力可在同群拍板且不能花两次', async (t) => {
  const { chat, pair, request, calls } = await setup(t, true)
  const { send, events } = await pair({ chat: true })
  const { group, direct, members, hidden, room } = required(chat, 'chat')
  const stream = await events(group.id)
  const directed = {
    channelId: group.id,
    key: randomUUID(),
    revision: group.revision,
    message: '检查部署',
    target: members[0].id,
    optionKey: members[0].key,
  }
  await send('/message', { ...directed, channelId: hidden.id }, 403)
  await send('/message', { ...directed, revision: -1 }, 409)
  await send('/message', { ...directed, explore: true }, 400)
  await send('/message', { ...directed, relay: { members, limit: 9 } }, 400)
  await send('/message', { ...directed, relay: { members, limit: 3, reviewer: 'dsh' } }, 400)
  const privateAsk = { ...directed, channelId: direct.id, revision: direct.revision, key: randomUUID() }
  await send('/message', { ...privateAsk, target: 'dsh' }, 403)
  await send('/message', privateAsk)
  const personal = await request(`orchestration/channels/${direct.id}/room`)
  assert.equal(personal.messages.at(-1).text, '收到，喵~')
  assert.ok(!JSON.stringify(stream.frames).includes(privateAsk.key))
  const relay = { ...directed, relay: { members, limit: 2 } }
  await send('/message', relay)
  const end = await stream.next((frame) => frame.data.messages?.some((m) => m.relay))
  assert.equal(
    required(
      required(
        required(
          required(end.data.messages, 'end.data.messages').find((m) => m.relay),
          'find'
        ).relay,
        'value'
      ).question,
      'value'
    ).prompt,
    '先发布哪个版本？'
  )
  await send('/message', relay, 409)
  const reply = { ...directed, key: randomUUID(), message: '甲', resolveRound: directed.key }
  await send('/message', reply)
  await stream.next((frame) => frame.data.chunk?.text === '收到，喵~')
  await send('/message', { ...reply, key: randomUUID() }, 409)
  const { messages } = await request(`${room}/room`)
  assert.equal(messages.filter((m: { kind: string }) => m.kind === 'resume').length, 1)
  assert.deepEqual(calls, ['codex', 'codex', 'dsh', 'codex'])
})

test('只能停止自己发起的调用，撤销配对会结束本设备咨询', async (t) => {
  const { chat, pair, desk, request } = await setup(t, true)
  const { send, id } = await pair({ chat: true })
  const other = await pair({ chat: true }, (await required(desk, 'desk')({ action: 'renew' })).code)
  const channelId = required(chat, 'chat').group.id,
    key = randomUUID()
  await send('/message', {
    channelId,
    key,
    revision: required(chat, 'chat').group.revision,
    target: 'codex',
    optionKey: required(chat, 'chat').members[0].key,
    message: '请等撤销',
  })
  await other.send('/cancel', { channelId, key }, 403)
  assert.equal((await request(`${required(chat, 'chat').room}/activity`)).activity[0].key, key)
  await required(desk, 'desk')({ action: 'revoke', id })
  assert.equal((await request(`${required(chat, 'chat').room}/activity`)).activity.length, 0)
})

test('手机交接仅引用本次授权后已收到的群回复，不转发提问、私聊或其他上下文', async (t) => {
  const { chat, pair, request, calls, prompts, desk } = await setup(t, true)
  const { group, direct, members, room } = required(chat, 'chat')
  async function ask(channel = group, message = '不可转发的原提问') {
    const key = randomUUID()
    await request(`orchestration/channels/${channel.id}/room`, {
      key,
      revision: channel.revision,
      target: members[0].id,
      optionKey: members[0].key,
      message,
    })
    return key
  }
  const old = await ask()
  const { send, events } = await pair({ chat: true })
  const readonly = await pair({}, (await required(desk, 'desk')({ action: 'renew' })).code)
  const key = await ask()
  const quote = `${key}-reply`
  const base = {
    channelId: group.id,
    revision: group.revision,
    message: '仅复核这条回复',
    quote,
    handoff: true,
    target: members[1].id,
    optionKey: members[1].key,
  }
  const forward = (patch = {}, status = 403) =>
    send('/message', { ...base, key: randomUUID(), ...patch }, status)
  await forward() // Reply exists but this session has not opened the room.
  const stream = await events(group.id)
  const snapshot = required((await stream.next()).data.snapshot, 'value').messages
  assert(
    !required(
      required(snapshot, 'snapshot').find((row) => row.id === `${old}-reply`),
      'find'
    ).transferable
  )
  assert.equal(
    required(
      required(snapshot, 'snapshot').find((row) => row.id === quote),
      'find'
    ).transferable,
    true
  )
  const others = await readonly.events(group.id)
  assert(
    !required(required((await others.next()).data.snapshot, 'value').messages, 'value').some(
      (row) => row.transferable
    )
  )
  await readonly.send('/message', { ...base, key: randomUUID() }, 403)
  const privateKey = await ask(direct, '私聊不可外传')
  const before = calls.length
  await forward({ quote: `${privateKey}-reply` })
  await forward({ quote: `${old}-reply` })
  await forward({ quote: key })
  await forward({ handoff: false }, 400)
  await forward({ handoff: undefined }, 400)
  await forward({ quote: undefined }, 400)
  await forward({ target: undefined }, 400)
  await forward({ target: members[0].id, optionKey: members[0].key })
  await forward({ target: 'system' })
  await forward({ thread: key }, 400)
  await forward({ groupHistory: true }, 400)
  await forward({ resolveRound: key }, 400)
  await forward({ relay: { members, limit: 2 } }, 400)
  await forward(
    { channelId: direct.id, revision: direct.revision, target: members[0].id, optionKey: members[0].key },
    400
  )
  await request(`${room}/preferences`, { action: 'visibility', key: quote, value: true })
  await forward()
  assert.equal(calls.length, before)
  await request(`${room}/preferences`, { action: 'visibility', key: quote, value: false })
  const handoffKey = randomUUID()
  await forward({ key: handoffKey }, 200)
  await stream.next((frame) =>
    frame.data.messages?.some((row) => row.quote === handoffKey && row.kind === 'reply')
  )
  const saved = (await request(`${room}/room`)).messages.find((row: { id: string }) => row.id === handoffKey)
  assert.equal(saved.kind, 'handoff')
  assert.equal(saved.quote, quote)
  assert.equal(saved.text, base.message)
  const prompt = prompts.at(-1)
  assert.doesNotMatch(required(prompt, 'prompt'), /不可转发的原提问|私聊不可外传/)
  const material = JSON.parse(required(required(prompt, 'prompt').split('\n').at(-1), 'payload'))
  assert.equal(material.message, base.message)
  assert.deepEqual(material.history, [[members[0].id, '收到，喵~']])
  await forward({ key: handoffKey }, 409)
  await request(`${room}/room`, { key, action: 'withdraw', revision: group.revision })
  await forward()
  assert.deepEqual(calls.slice(before), [members[1].id])
})

test('mobile amendment pins the delivery, cannot exceed scope, and always returns to plan review', async (t) => {
  const { pair, task, request, file } = await setup(t)
  const { send } = await pair({ approve: true, amend: true })
  await send('/approve', {
    id: task.id,
    gate: 'plan',
    version: task.orchestration.planVersion,
    digest: task.orchestration.planHash,
    updatedAt: task.updatedAt,
    decision: 'approve',
    nonce: randomUUID(),
  })
  const original = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval')
  const view = required((await send('/sync')).task, 'view')
  assert.equal(view.amendFinal, false)
  assert.equal(view.amend, true)
  const edit = {
    id: task.id,
    version: view.version,
    digest: view.gate?.digest,
    updatedAt: view.updatedAt,
    scope: 'all',
    note: '只改首页文案',
    nonce: randomUUID(),
  }
  for (const fields of [
    { digest: 'older' },
    { version: view.version + 1 },
    { updatedAt: 'old' },
    { scope: 'final' },
  ]) {
    await send('/amend', { ...edit, ...fields }, 409)
  }
  await send('/amend', { ...edit, scope: 'foreign' }, 400)
  await send('/amend', { ...edit, note: ' ' }, 400)
  await send('/amend', edit)
  await send('/amend', edit, 409)
  const next = (await request(`${tasks}/${task.id}`)).task as JobRecord
  assert.equal(next.orchestration.status, 'awaiting_approval')
  assert.equal(next.orchestration.planVersion, view.version + 1)
  assert.equal(next.orchestration.policy.budgets.maxCalls, original.orchestration.policy.budgets.maxCalls)
  assert.equal(next.orchestration.approvals.at(-1)?.decision, 'request_changes')
  assert.equal(await readFile(file, 'utf8'), 'export default 1;')
})
