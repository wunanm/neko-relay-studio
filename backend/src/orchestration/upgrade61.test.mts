import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { required } from '../required.mts'
import { codexPool } from './drivers/codex/pool.mts'
import { historyBudget } from './roomPrompt.mts'
import { taskFixture } from './sparseFixture.mts'
import { indexTask, installSearch, searchChannels, searchTasks, taskList } from './taskIndex.mts'
import { installTaskStorage, migrateTaskStorage, packTask, unpackTask } from './taskStorage.mts'
import { deviceSubnet, trustedPhones } from './trustedPhones.mts'

function setup(t: import('node:test').TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(
    "CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE core_channels(id TEXT PRIMARY KEY,kind TEXT); CREATE TABLE core_room(seq INTEGER PRIMARY KEY,id TEXT,channel_id TEXT,peer TEXT,hidden INTEGER,kind TEXT,text TEXT,task_id TEXT,thread TEXT); INSERT INTO core_channels VALUES ('g','group'),('d','direct')"
  )
  installTaskStorage(db)
  return db
}
test('task history preserves replay revisions and deduplicates candidate source inside one transaction', (t) => {
  const db = setup(t),
    code = '用户代码'.repeat(20000)
  const task = {
    id: 'a',
    command: 'first',
    orchestration: {
      documents: { f: code },
      project: { source: { g: code } },
      attempts: [{ files: { f: code } }],
      events: [{ seq: 1 }],
      invocations: [{ id: 'm', status: 'running' }],
    },
  }
  db.exec('BEGIN IMMEDIATE')
  const first = packTask(db, task)
  assert.ok(first.length < 1000)
  db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(task.id, first)
  db.exec('COMMIT')
  assert.deepEqual(unpackTask(db, first), task)
  task.orchestration.invocations[0].status = 'done'
  task.orchestration.events.push({ seq: 2 })
  const second = packTask(db, task)
  assert.deepEqual(unpackTask(db, second), task)
  assert.equal(unpackTask(db, first).orchestration.invocations[0].status, 'running')
  assert.equal(unpackTask(db, first).orchestration.events.length, 1)
  assert.equal(
    required(
      db.prepare('SELECT count(*) n FROM core_task_objects WHERE body=?').get(JSON.stringify(code)),
      'get'
    ).n,
    1
  )
  db.exec('DELETE FROM core_task_objects')
  assert.throws(() => unpackTask(db, second), /校验失败/)
})
test('task projection, trigram search and short Chinese queries support migration, hiding and revocation', (t) => {
  const db = setup(t)
  const task = taskFixture({
    id: 'a',
    updatedAt: '2026',
    title: 'demo',
    command: '代码走查',
    orchestration: { status: 'completed', documents: { 'result.md': 'The "result" is here' } },
  })
  db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(task.id, JSON.stringify(task))
  installSearch(db, (raw: unknown) => JSON.parse(String(raw)))
  installSearch(db, (raw: unknown) => JSON.parse(String(raw)))
  const first = taskList(db)[0]
  assert('title' in first)
  assert.equal(first.title, 'demo')
  assert.equal(searchTasks(db, '代码走查')[0].source, '需求')
  assert.equal(searchTasks(db, '"RESULT"')[0].source, '交付')
  db.exec(
    "INSERT INTO core_room VALUES(1,'q','g','',0,'ask','我是消息 A_B%','a',NULL),(2,'d','d','',0,'ask','我是消息','a',NULL)"
  )
  assert.equal(searchChannels(db, '我是消息').length, 1)
  assert.equal(searchChannels(db, '消息').length, 1)
  assert.equal(searchChannels(db, 'A_B%').length, 1)
  db.exec('UPDATE core_room SET hidden=1')
  assert.equal(searchChannels(db, '消息').length, 0)
  db.exec("UPDATE core_room SET kind='withdrawn',hidden=0")
  assert.equal(searchChannels(db, '我是消息').length, 0)
  task.command = '新的需求'
  indexTask(db, task)
  assert.equal(searchTasks(db, '代码走查').length, 0)
})
test('history reserves room for model, current input and files', () => {
  const prompt = { message: '继续', attachments: [{ text: 'x'.repeat(1000) }] }
  assert.ok(historyBudget({ contextWindow: 8192 }, prompt) < historyBudget({ contextWindow: 65536 }, prompt))
  assert.equal(historyBudget({ contextWindow: 65536 }, prompt), 32000)
})
test('phone network grants use private IPv4 and a /24 or narrower interface mask', () => {
  assert.equal(deviceSubnet('192.168.10.9', '192.168.10.52', '255.255.0.0'), '192.168.10.0/24')
  assert.equal(deviceSubnet('192.168.10.9', '192.168.11.52', '255.255.0.0'), undefined)
  assert.equal(deviceSubnet('172.31.7.136', '172.31.7.141', '255.255.255.240'), '172.31.7.128/28')
  assert.equal(deviceSubnet('172.31.7.136', '172.31.7.120', '255.255.255.240'), undefined)
  assert.equal(deviceSubnet('10.0.9.99', '10.0.9.100'), undefined)
  assert.equal(deviceSubnet('10.0.9.99', '10.0.9.100', '255.255.0.240'), undefined)
  assert.equal(deviceSubnet('100.64.3.20', '100.64.3.30', '255.255.255.0'), undefined)
  assert.equal(deviceSubnet('203.0.113.5', '203.0.113.6', '255.255.255.0'), undefined)
  assert.equal(deviceSubnet('::1', '::1', '255.255.255.0'), undefined)
})

test('trusted device proof is fresh, scoped, revocable and survives a host restart', async () => {
  let list: Awaited<ReturnType<Parameters<typeof trustedPhones>[0]['read']>> = [],
    now = 100
  const init = () =>
    trustedPhones({
      read: async () => list,
      write: async (next) => {
        list = next
      },
      now: () => now,
    })
  const kp = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ])
  const key = Buffer.from(await webcrypto.subtle.exportKey('spki', kp.publicKey)).toString('base64')
  const link = { url: 'https://127.0.0.1:52147', channels: ['g'] }
  const ip = '127.0.0.1'
  const id = await init().remember(link, key),
    host = init()
  async function proof(scope = link) {
    const challenge = host.challenge(scope, ip)
    const signature = Buffer.from(
      await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, Buffer.from(challenge))
    ).toString('base64')
    return { key, challenge, signature }
  }
  assert.equal(await host.preferredPort(link, ip, [42147, 52147]), 52147)
  assert.equal(await host.preferredPort(link, '127.0.0.2', [42147, 52147]), undefined)
  const auth = await proof()
  const verified = await host.authenticate(link, ip, auth, '127.0.0.1/32')
  assert.equal(verified?.id, id)
  assert.equal(verified?.access, undefined)
  assert.equal(await host.authenticate(link, ip, auth), undefined)
  const different = { ...link, channels: ['d'] }
  assert.equal(await host.authenticate(different, ip, await proof(different)), undefined)
  const expired = await proof()
  now += 31000
  assert.equal(await host.authenticate(link, ip, expired), undefined)
  const permission = { chat: true, approve: true, subnetPrefix: '127.0.0.1/32' }
  const grantedAt = now
  await init().remember(link, key, permission)
  const fallback = { ...link, url: 'https://127.0.0.1:42147' }
  assert.equal(
    await host.authenticate(fallback, ip, await proof(fallback), permission.subnetPrefix),
    undefined
  )
  await host.remember(fallback, key, permission)
  assert.equal(await host.preferredPort(fallback, ip, [52147, 42147]), 42147)
  assert.equal(await host.authenticate(link, ip, await proof(), permission.subnetPrefix), undefined)
  await host.remember(link, key, permission)
  const access = await host.authenticate(link, ip, await proof(), permission.subnetPrefix)
  assert.deepEqual(access?.access, { chat: true, approve: false, expiresAt: grantedAt + 7 * 86400000 })
  assert.equal(list[0].access?.write, false)
  assert.equal((await host.authenticate(link, ip, await proof(), '10.0.1.0/24'))?.access, undefined)
  assert.equal((await host.authenticate(link, ip, await proof()))?.access, undefined)
  assert.equal(await host.authenticate(link, '127.0.0.2', await proof(), permission.subnetPrefix), undefined)
  now += 7 * 86400000
  const downgraded = await host.authenticate(link, ip, await proof(), permission.subnetPrefix)
  assert.equal(downgraded?.id, id)
  assert.equal(downgraded?.access, undefined)
  now += 23 * 86400000
  assert.equal(await host.authenticate(link, ip, await proof(), permission.subnetPrefix), undefined)
  await host.remember(link, key, permission)
  const pending = await proof()
  const revoking = host.authenticate(link, ip, pending, permission.subnetPrefix)
  await host.forget(id)
  assert.equal(await revoking, undefined)
  assert.equal(await host.authenticate(link, ip, await proof()), undefined)
})

test('upgrade verifies the old snapshot and preserves exact older idempotent responses across restarts', (t) => {
  const db = setup(t)
  db.exec('CREATE TABLE core_commands(scope TEXT PRIMARY KEY, response TEXT)')
  const prior = {
    id: 'a',
    orchestration: {
      invocations: [{ id: 'x', state: 'started' }],
      events: [1],
      outputs: ['xx'.repeat(4000)],
    },
  }
  const now = structuredClone(prior)
  now.orchestration.events.push(2)
  now.orchestration.invocations[0].state = 'done'
  const diff = structuredClone(prior)
  diff.orchestration.events = [9]
  db.prepare("INSERT INTO core_tasks VALUES('a',?)").run(JSON.stringify(now))
  const remember = db.prepare('INSERT INTO core_commands VALUES(?,?)')
  remember.run('prior', JSON.stringify(prior))
  remember.run('other', JSON.stringify(diff))
  migrateTaskStorage(db)
  migrateTaskStorage(db)
  const compact = required(db.prepare('select body from core_tasks').get(), 'get').body
  assert.ok(String(compact).length < 500)
  assert.deepEqual(unpackTask(db, String(compact)), now)
  for (const [scope, expected] of [
    ['prior', prior],
    ['other', diff],
  ]) {
    const cached = required(
      db.prepare('select response from core_commands where scope=?').get(String(scope)),
      'get'
    ).response
    assert.deepEqual(unpackTask(db, String(cached)), expected)
  }
})

test('effective model context follows the selected CLI model, never a different cached entry', async () => {
  const instance = codexPool({ env: { NEKO_CODEX_ENABLED: '1' } }, async () => ({
    gptModels: [
      {
        id: 'selected',
        label: 'selected',
        tagline: '',
        defaultEffort: 'medium',
        efforts: ['medium'],
        contextWindow: 128000,
      },
    ],
    reasoningEfforts: [],
  }))
  assert.ok(instance)
  const [member] = instance.configure({ codex: { model: 'selected' } })
  await instance.refresh()
  assert.equal(historyBudget(member, { message: 'ok' }), 32000)
  const [other] = instance.configure({ codex: { model: 'other' } })
  await instance.refresh()
  assert.ok(historyBudget(other, { message: 'ok' }) < 32000)
})
