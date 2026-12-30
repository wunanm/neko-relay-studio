import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { required } from '../required.mts'
import { createApiStore } from './apiStore.mts'
import { receiptQuery } from './channels.mts'
import { beginConsultation } from './consultation.mts'
import { recordUsage } from './ledger.mts'
import { taskFixture } from './sparseFixture.mts'
import { maintainStorage } from './storageMaintenance.mts'
import { installReferences } from './taskObjectRefs.mts'
import {
  installTaskStorage,
  migrateTaskStorage,
  packCurrentTask,
  readStoredTask,
  unpackTask,
  verifyTaskStorage,
} from './taskStorage.mts'

async function setup(t: TestContext) {
  const store = createApiStore(':memory:')
  await store.open()
  t.after(async () => {
    await store.close()
  })
  let connection: DatabaseSync | undefined
  store.commit(null, null, (db) => {
    connection = db
    return undefined
  })
  const db = required<DatabaseSync | undefined>(connection, 'db')
  const save = db.prepare(
    'INSERT INTO core_tasks VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body'
  )
  const query = (sql: string) => Number(db.prepare(sql).get()?.n)
  function persist(
    i: number,
    tick: number,
    scope?: string,
    state: { status?: string; invocations?: object[]; reservations?: object[] } = {}
  ) {
    const id = `t${i}`
    const status = tick === 11 ? 'completed' : 'running'
    const task = taskFixture({
      id,
      title: 'bench',
      createdAt: '2026-01-01',
      updatedAt: '2026-01-01',
      orchestration: {
        status,
        events: [{ seq: 1 }],
        invocations: [{ id: 'call', status, terminal: [{ text: `line-${tick}` }], activity: [{ tick }] }],
        documents: { 'input.txt': `content ${i}` },
        ...state,
      },
    })
    db.exec('BEGIN IMMEDIATE')
    try {
      const body = packCurrentTask(db, task, !!scope)
      save.run(id, body)
      if (scope)
        db.prepare(
          "INSERT INTO core_commands(scope,fingerprint,response,created_at) VALUES(?,?,?,'2026-01-01T00:00:00.000Z')"
        ).run(scope, 'fingerprint', body)
      db.exec('COMMIT')
      return task
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return { store, db, persist, query }
}
test('v2 migration rolls back all DDL on interruption, preserves replies and reopens at v3', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT);
 CREATE TABLE core_commands(scope TEXT PRIMARY KEY,fingerprint TEXT,response TEXT);
 PRAGMA user_version=2;`)
  installTaskStorage(db)
  installReferences(db)
  db.exec(`CREATE TABLE task_storage_migrations(version INTEGER PRIMARY KEY);
 INSERT INTO task_storage_migrations VALUES(1),(2);
 INSERT INTO core_tasks VALUES('t1','{"id":"t1","orchestration":{"status":"completed"}}');
 INSERT INTO core_commands VALUES('replay','fp','{"id":"t1","orchestration":{"status":"completed"}}');
 CREATE INDEX commands_by_age ON core_commands(scope);`)
  assert.throws(() => migrateTaskStorage(db), /already exists/)
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 2)
  assert.ok(
    !db
      .prepare('PRAGMA table_info(core_commands)')
      .all()
      .some((c) => c.name === 'created_at')
  )
  db.exec('DROP INDEX commands_by_age')
  migrateTaskStorage(db)
  migrateTaskStorage(db)
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 3)
  assert.ok(db.prepare("SELECT created_at FROM core_commands WHERE scope='replay'").get()?.created_at)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})
test('500 tasks and 5000 stream updates retain immutable replay, with no orphaned objects', async (t) => {
  const { db, persist, query } = await setup(t)
  const begin = performance.now()
  for (let i = 0; i < 500; i++) persist(i, 0, i === 0 ? 'first' : undefined)
  for (let tick = 1; tick <= 10; tick++) for (let i = 0; i < 500; i++) persist(i, tick)
  const load = () => readStoredTask(db, 't0', (body) => unpackTask(db, body))
  assert.deepEqual(load()?.orchestration.invocations[0].activity, [{ tick: 10 }])
  assert.equal(query('SELECT count(*) n FROM core_call_streams'), 500)
  db.exec("BEGIN;UPDATE core_call_streams SET body='{}' WHERE task_id='t0'")
  assert.throws(load)
  db.exec('ROLLBACK')
  for (let i = 0; i < 500; i++) persist(i, 11)
  const elapsed = Math.round(performance.now() - begin)
  const revisions = query('SELECT count(*) n FROM core_invocation_history')
  assert.equal(revisions, 1001)
  const orphans = () =>
    query(
      `SELECT count(*) n FROM core_task_objects o WHERE NOT EXISTS(SELECT 1 FROM core_task_object_refs t WHERE t.digest=o.digest) AND NOT EXISTS(SELECT 1 FROM core_command_object_refs c WHERE c.digest=o.digest)`
    )
  const reclaimed = orphans()
  assert.ok(reclaimed > 0)
  for (let i = 0; i < 20 && orphans(); i++) maintainStorage(db, new Date('2026-01-02'))
  assert.equal(orphans(), 0)
  assert.equal(query('SELECT count(*) n FROM core_call_streams'), 0)
  const old = unpackTask(db, String(db.prepare('SELECT response FROM core_commands').get()?.response))
  assert.deepEqual(old.orchestration.invocations[0].activity, [{ tick: 0 }])
  assert.deepEqual(load()?.orchestration.invocations[0].activity, [{ tick: 11 }])
  verifyTaskStorage(db)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  t.diagnostic(
    JSON.stringify({
      elapsed,
      revisions,
      reclaimed,
      orphans: orphans(),
      bytes: query('SELECT page_count * page_size AS n FROM pragma_page_count,pragma_page_size'),
    })
  )
})
test('pending charges, writes and active work survive TTL, old keys cannot replay after a late bill', async (t) => {
  const { store, db, persist, query } = await setup(t)
  persist(1, 11, 'paid')
  persist(2, 11, 'write')
  persist(3, 0, 'active')
  db.exec(`INSERT INTO core_writebacks VALUES('t2','token','{}');
 INSERT INTO core_ledger(invocation_id,task_id,agent_id,provider,model,phase,snapshot,updated_at) VALUES('inv','t1','a','fake','m','pending_bill','{}','2026-01-01');
 WITH RECURSIVE it(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM it WHERE i<1200)
 INSERT INTO core_deferred_events SELECT i,'t1','x','2026-02-01','test' FROM it;
 INSERT INTO core_deferred_events VALUES(1201,'t1','x','2025-01-01','test')`)
  const now = new Date('2026-02-02')
  assert.equal(maintainStorage(db, now).commands, 0)
  assert.equal(query('SELECT count(*) n FROM core_deferred_events'), 1000)
  assert.equal(query('SELECT min(seq) n FROM core_deferred_events'), 201)
  db.exec("UPDATE core_ledger SET phase='reconciled',receipt='late'")
  assert.equal(maintainStorage(db, now).commands, 1)
  assert.equal(query('SELECT count(*) n FROM core_commands'), 2)
  assert.equal(query("SELECT count(*) n FROM core_ledger WHERE receipt='late'"), 1)
  assert.ok(store.hasCommand('paid'))
  let executed = false
  for (const [value, code] of [
    ['fingerprint', 'IDEMPOTENCY_EXPIRED'],
    ['changed', 'IDEMPOTENCY_KEY_REUSED'],
  ] as const)
    assert.throws(
      () =>
        store.commit('paid', value, () => {
          executed = true
          return undefined
        }),
      { code, status: 409 }
    )
  assert.equal(executed, false)
  verifyTaskStorage(db)
})
test('retention expires rejected replies but permanently consumes their keys', async (t) => {
  const { db, store, persist, query } = await setup(t)
  persist(1, 11, 'rejected', { status: 'rejected' })
  persist(2, 11, 'review', { status: 'awaiting_merge_approval' })
  assert.equal(maintainStorage(db, new Date('2026-01-03')).commands, 0)
  assert.equal(maintainStorage(db, new Date('2026-02-02')).commands, 1)
  maintainStorage(db, new Date('2036-02-02'))
  assert.equal(query("SELECT count(*) n FROM core_commands WHERE scope='review'"), 1)
  assert.throws(() => store.commit('rejected', 'fingerprint', () => assert.fail()), {
    code: 'IDEMPOTENCY_EXPIRED',
  })
  assert.throws(() => store.commit('rejected', 'changed', () => assert.fail()), {
    code: 'IDEMPOTENCY_KEY_REUSED',
  })
  verifyTaskStorage(db)
})
test('retention needs positive proof of final quota usage or a zero receipt for every call', async (t) => {
  const { db, persist } = await setup(t)
  const usage = { input: 2, output: 3 }
  const hold = { unit: 'calls', status: 'settled', actualAmount: 1 }
  const money = { unit: 'unknown_cost', status: 'held' }
  let i = 0
  function logged(scope: string, holds: object[], overrides: object = {}) {
    const id = `call${++i}`
    const task = persist(i, 11, scope, {
      invocations: [
        {
          id,
          agentId: 'a',
          providerId: 'fake',
          modelId: 'fixture',
          kind: 'execution',
          status: 'succeeded',
          providerCallStartedAt: '2026-01-01',
          usage,
          ...overrides,
        },
      ],
      reservations: holds.map((item) => ({ invocationId: id, ...item })),
    })
    recordUsage(db, task)
    return task.id
  }
  logged('quota', [hold])
  logged('missing', [])
  logged('other', [{ ...hold, invocationId: 'elsewhere' }])
  logged('held', [{ ...hold, status: 'held' }])
  logged('unpriced', [hold, money])
  logged('zero-held', [hold, money], { billedMicros: 0 })
  logged('zero-quota', [hold], { billedMicros: 0 })
  logged('invalid-zero', [hold], { billedMicros: false })
  logged('quoted', [hold], { quote: { reservedMicros: 10, rates: { input: 1, output: 1 } } })
  logged('pending', [hold, { ...money, status: 'pending_settlement' }])
  logged('unresolved', [hold, { ...money, status: 'unresolved' }])
  logged('unknown', [hold], { status: 'unknown' })
  logged('running', [hold], { status: 'running' })
  const mixed = logged('mixed', [hold])
  beginConsultation(db, mixed, 'fixture', 'second', { bytes: 0 })
  for (const [key, billed] of [
    ['zero', 0],
    ['priced', 1],
    ['absent', undefined],
  ] as const) {
    const task = persist(++i, 11, key)
    beginConsultation(db, task.id, 'fixture', key, { bytes: 0 })(usage, false, billed)
  }
  const rows = () => db.prepare('SELECT * FROM core_ledger ORDER BY invocation_id').all()
  const before = rows()
  assert.equal(before.find((row) => row.invocation_id === 'call1')?.phase, 'usage_recorded')
  const now = new Date('2026-02-02')
  for (let pass = 0; pass < 3; pass++) maintainStorage(db, now)
  assert.deepEqual(
    db
      .prepare('SELECT scope FROM core_expired_commands ORDER BY scope')
      .all()
      .map((row) => row.scope),
    ['quota', 'zero', 'zero-quota']
  )
  assert.deepEqual(rows(), before)
  verifyTaskStorage(db)
})
test('actual receipt queries use indexed ledger lookups including legacy room fallback', async (t) => {
  const { db, persist } = await setup(t)
  persist(1, 11)
  db.exec(`INSERT INTO core_channels(id,kind,title,revision,created,updated) VALUES('room','group','room',1,'now','now');
 INSERT INTO core_room(id,channel_id,peer,sender,target,kind,text,at,profile) VALUES('old','room','','user','a','ask','x','now','{"batch":"b"}');
 INSERT INTO core_ledger(invocation_id,task_id,agent_id,provider,model,phase,snapshot,updated_at) VALUES
 ('chat-old','t1','a','fake','m','reconciled','{}','now'),
 ('chat-new','t1','a','fake','m','reconciled','{"channelId":"room"}','now'),
 ('chat-extra','t1','a','fake','m','reconciled','{"channelId":"elsewhere"}','now')`)
  for (const keyed of [false, true]) {
    const args = [keyed ? '["new","extra"]' : 'room', 'room']
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${receiptQuery(keyed)}`)
      .all(...args)
      .map((r) => String(r.detail))
      .join(' | ')
    t.diagnostic(plan)
    assert.doesNotMatch(plan, /\bSCAN (core_ledger|l)\b/i)
    assert.deepEqual(
      db
        .prepare(receiptQuery(keyed))
        .all(...args)
        .map((r) => r.messageId),
      keyed ? ['new'] : ['new', 'old']
    )
  }
  const plan = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT id FROM core_room WHERE channel_id=? AND sender='user' AND kind='ask' AND json_extract(profile,'$.batch')=?`
    )
    .all('room', 'b')
  assert.ok(plan.some((r) => String(r.detail).includes('room_by_batch')))
})
