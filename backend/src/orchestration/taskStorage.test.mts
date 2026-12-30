import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import { required, storedText } from '../required.mts'
import { createApiStore } from './apiStore.mts'
import { taskFixture } from './sparseFixture.mts'
import { collectTaskObjects, hasTable } from './taskObjectRefs.mts'
import {
  installTaskStorage,
  migrateTaskStorage,
  packTask,
  readStoredTask,
  unpackTask,
  verifyTaskStorage,
} from './taskStorage.mts'

const digest = (data: string) => createHash('sha256').update(data).digest('hex')
const oldText = '旧代码'.repeat(7000)
const newText = '新代码'.repeat(8000)
function fixture(value = oldText, id = 'task') {
  const files = { 'sample.ts': value }
  return taskFixture({
    id,
    title: 'task',
    command: 'private',
    workspacePath: 'project',
    updatedAt: '2026-01-01',
    createdAt: '2026-01-01',
    orchestration: {
      status: 'running',
      planVersion: 1,
      planHash: 'plan',
      plan: { strategy: 'direct', nodes: [{ id: 'a', role: 'coder', dependsOn: [], goal: oldText }] },
      nodeStates: { a: { status: 'running' } },
      assignments: { a: 'dev' },
      policy: { budgets: { maxCalls: 2 } },
      events: [{ seq: 1 }, { seq: 2 }, { seq: 3 }],
      invocations: [{ id: 'call', status: 'running' }],
      attempts: [{ files, reason: oldText }],
      project: { source: files },
      documents: files,
    },
  })
}
function setup(t: TestContext, file = ':memory:') {
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
    CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT);
    CREATE TABLE core_commands(scope TEXT PRIMARY KEY,fingerprint TEXT,response TEXT);
    PRAGMA user_version=1;`)
  installTaskStorage(db)
  return db
}
function save(db: DatabaseSync, value = oldText, id = 'task', scope?: string) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const body = packTask(db, fixture(value, id))
    db.prepare('INSERT INTO core_tasks VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(
      id,
      body
    )
    if (scope)
      db.prepare('INSERT INTO core_commands(scope,fingerprint,response) VALUES(?,?,?)').run(
        scope,
        scope,
        body
      )
    db.exec('COMMIT')
    return body
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  }
}

test('only control data is read for waves, bounded event tails omit payloads and incomplete snapshots cannot overwrite tasks', async (t) => {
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
  save(db)
  const header = required(store.readHeader('task'), 'header')
  assert.ok(Buffer.byteLength(JSON.stringify(header)) < 16 * 1024)
  assert.deepEqual(header.orchestration.plan?.nodes, [{ id: 'a', role: 'coder', dependsOn: [] }])
  assert.equal(header.orchestration.policy?.budgets.maxCalls, 2)
  assert.equal(header.orchestration.assignments?.a, 'dev')
  assert.equal(header.orchestration.nodeStates?.a.status, 'running')
  assert.equal(header.orchestration.planHash, 'plan')
  assert.doesNotMatch(JSON.stringify(header), /旧代码|private|invocations|documents|attempts/)
  assert.deepEqual(store.read('task'), fixture())
  assert.deepEqual(store.read('task', { includeObjects: true, eventsTail: 2 })?.orchestration.events, [
    { seq: 2 },
    { seq: 3 },
  ])
  const tail = required(store.read('task', { eventsTail: 2 }), 'tail')
  tail.orchestration.events.push(tail.orchestration.events[0])
  assert.throws(() => packTask(db, { ...tail }), /摘要/)
  assert.throws(() => store.read('task', { eventsTail: -1 }), RangeError)
  assert.equal(store.readHeader('missing'), undefined)
  const wide = fixture()
  wide.orchestration.assignments = { a: oldText }
  db.prepare('UPDATE core_tasks SET body=?').run(packTask(db, wide))
  const bounded = required(store.readHeader('task'), 'bounded header')
  assert.ok(bounded.partial)
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) < 16 * 1024)
  assert.deepEqual(store.read('task'), wide)
  db.exec('DROP TABLE core_task_objects; DROP TABLE core_invocation_history')
  const summary = required(store.read('task', { includeObjects: false, eventsTail: 1 }), 'summary')
  assert.deepEqual(summary.orchestration.events, [{ seq: 3 }])
  assert.throws(() => packTask(db, Object.assign(fixture(), summary)), /摘要/)
  db.exec('DROP TABLE core_events')
  assert.deepEqual(store.readHeader('task'), bounded)
  assert.deepEqual(store.read('task', { includeObjects: false, eventsTail: 0 })?.orchestration.events, [])
  assert.throws(() => store.read('task'), /core_task_objects/)
})

test('nested and shared files survive updates and GC while any current task or exact replay owns them', (t) => {
  const db = setup(t)
  migrateTaskStorage(db)
  const first = save(db, oldText, 'task', 'keep')
  save(db, oldText, 'other')
  save(db, newText)
  const key = digest(JSON.stringify(oldText))
  const owners = () =>
    db
      .prepare('SELECT task_id FROM core_task_object_refs WHERE digest=?')
      .all(key)
      .map((r) => r.task_id)
  assert.deepEqual(owners(), ['other'])
  assert.equal(
    db.prepare('SELECT scope FROM core_command_object_refs WHERE digest=?').get(key)?.scope,
    'keep'
  )
  db.exec("DELETE FROM core_tasks WHERE id='other'")
  assert.deepEqual(owners(), [])
  collectTaskObjects(db, new Date('2026-01-01'))
  assert.deepEqual(unpackTask(db, first), fixture())
  verifyTaskStorage(db)
  db.exec("DELETE FROM core_commands WHERE scope='keep'")
  assert.ok(collectTaskObjects(db, new Date('2026-01-01')) > 0)
  assert.equal(collectTaskObjects(db, new Date('2026-01-02')), 0)
  assert.equal(db.prepare('SELECT 1 FROM core_task_objects WHERE digest=?').get(key), undefined)
  assert.deepEqual(
    readStoredTask(db, 'task', (body) => unpackTask(db, body)),
    fixture(newText)
  )
  verifyTaskStorage(db)
})

test('v1 migration verifies old digests, preserves populated offline tables and rolls back all DDL after a late failure', (t) => {
  const db = setup(t)
  db.exec(`CREATE TABLE task_storage_migrations(version INTEGER PRIMARY KEY);
    INSERT INTO task_storage_migrations VALUES(1);
    CREATE TABLE core_neural_examples(id INTEGER);
    CREATE TABLE core_networks(owner TEXT);
    CREATE TABLE core_network_priors(data TEXT);
    INSERT INTO core_network_priors VALUES('keep');
    `)
  const file = JSON.stringify(oldText)
  const segment = JSON.stringify({ f: { $object: digest(file) } })
  const oldBody = JSON.stringify({
    id: 'legacy',
    orchestration: { status: 'running', invocations: [] },
    _storage: { format: 1, length: 1, segments: { documents: digest(segment) } },
  })
  db.prepare("INSERT INTO core_tasks VALUES('legacy',?)").run(oldBody)
  db.exec("INSERT INTO core_events VALUES('legacy',1,'1')")
  db.prepare("INSERT INTO core_commands VALUES('cached','original',?)").run(oldBody)
  const insert = db.prepare('INSERT INTO core_task_objects VALUES(?,?)')
  insert.run(digest(file), 'false')
  insert.run(digest(segment), segment)
  assert.throws(() => migrateTaskStorage(db), /摘要校验失败/)
  db.prepare('UPDATE core_task_objects SET body=? WHERE digest=?').run(file, digest(file))
  db.exec(
    "CREATE TRIGGER fault BEFORE UPDATE ON core_commands BEGIN SELECT RAISE(ABORT,'injected failure');END"
  )
  assert.throws(() => migrateTaskStorage(db), /injected failure/)
  assert.equal(hasTable(db, 'core_task_object_refs'), false)
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1)
  assert.equal(db.prepare('SELECT body FROM core_tasks').get()?.body, oldBody)
  assert.equal(db.prepare('SELECT response FROM core_commands').get()?.response, oldBody)
  assert.equal(db.prepare('SELECT count(*) n FROM core_task_objects').get()?.n, 2)
  db.exec('DROP TRIGGER fault')
  migrateTaskStorage(db)
  migrateTaskStorage(db)
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 3)
  assert.equal(db.prepare('SELECT data FROM core_network_priors').get()?.data, 'keep')
  collectTaskObjects(db)
  verifyTaskStorage(db)
  const cached = db.prepare('SELECT response FROM core_commands').get()?.response
  assert.deepEqual(unpackTask(db, storedText(cached)), {
    id: 'legacy',
    orchestration: { status: 'running', invocations: [], events: [1], documents: { f: oldText } },
  })
  db.exec("DELETE FROM core_command_object_refs WHERE scope='cached'")
  assert.throws(() => verifyTaskStorage(db), /引用索引校验/)
})

test('empty training tables are retired, idle GC limits batches and retries failed transactions', (t) => {
  const db = setup(t)
  db.exec(
    'CREATE TABLE core_neural_examples(id INTEGER); CREATE TABLE core_networks(owner TEXT); CREATE TABLE core_network_priors(data TEXT)'
  )
  migrateTaskStorage(db)
  for (const name of ['core_neural_examples', 'core_networks', 'core_network_priors'])
    assert.equal(hasTable(db, name), false)
  for (let i = 0; i < 502; i++)
    db.prepare('INSERT INTO core_task_objects VALUES(?,?)').run(digest(String(i)), String(i))
  db.exec(
    "CREATE TRIGGER failure BEFORE DELETE ON core_task_objects BEGIN SELECT RAISE(ABORT,'gc failed'); END"
  )
  assert.throws(() => collectTaskObjects(db, new Date('2026-03-01')), /gc failed/)
  assert.equal(db.prepare('SELECT day FROM core_object_gc').get(), undefined)
  db.exec('DROP TRIGGER failure')
  assert.equal(collectTaskObjects(db, new Date('2026-03-01'), 0), 500)
  assert.equal(collectTaskObjects(db, new Date('2026-03-01')), 2)
  assert.equal(collectTaskObjects(db, new Date('2026-03-02')), 0)
})

test('a WAL reader keeps the entire old snapshot across concurrent replacement, GC and aborted writes', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'neko-storage-test-'))
  const filename = path.join(home, 'fixture.sqlite')
  const writer = setup(t, filename)
  migrateTaskStorage(writer)
  save(writer)
  const reader = new DatabaseSync(filename)
  t.after(() => reader.close())
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writer.exec('BEGIN IMMEDIATE')
  assert.throws(() => collectTaskObjects(reader), /locked/)
  writer.exec('ROLLBACK')
  const previous = readStoredTask(reader, 'task', (body) => {
    save(writer, newText)
    assert.ok(collectTaskObjects(writer) > 0)
    return unpackTask(reader, body)
  })
  assert.deepEqual(previous, fixture())
  assert.deepEqual(
    readStoredTask(reader, 'task', (body) => unpackTask(reader, body)),
    fixture(newText)
  )
  writer.exec(
    "CREATE TRIGGER fault BEFORE INSERT ON core_commands BEGIN SELECT RAISE(ABORT,'aborted write'); END"
  )
  assert.throws(() => save(writer, oldText, 'task', 'interrupted'), /aborted write/)
  verifyTaskStorage(reader)
  assert.deepEqual(
    readStoredTask(reader, 'task', (body) => unpackTask(reader, body)),
    fixture(newText)
  )
  writer
    .prepare('UPDATE core_task_objects SET body=? WHERE digest=?')
    .run(JSON.stringify(oldText), digest(JSON.stringify(newText)))
  assert.throws(() => verifyTaskStorage(reader), /摘要校验失败/)
  assert.throws(() => save(writer, newText), /任务对象校验失败/)
})
