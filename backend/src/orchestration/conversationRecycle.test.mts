import { strict as assert } from 'node:assert'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { installRecycle, recycle } from './recycle.mts'

test('removing a conversation keeps linked tasks, rejects active rooms and restores only that row', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE core_channels(id TEXT PRIMARY KEY,title TEXT);
    CREATE TABLE channel_tasks(channel_id TEXT,task_id TEXT);
    CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT);
    INSERT INTO core_channels VALUES ('old','过去的项目'),('other','保留的群');
    INSERT INTO channel_tasks VALUES ('old','one'),('old','two');
    INSERT INTO core_tasks VALUES ('one','{"orchestration":{"status":"completed"}}'),
    ('two','{"orchestration":{"status":"running"}}')`)
    installRecycle(db)
    const input = { action: 'conversation', ids: ['old'] }
    const conflict = { code: 'RECYCLE_CONFLICT' }
    const remove = (busy = false) => recycle(db, input, undefined, () => busy)
    assert.throws(() => remove(), conflict)
    db.exec(`UPDATE core_tasks SET body='{"orchestration":{"status":"completed"}}' WHERE id='two'`)
    assert.throws(() => remove(true), conflict)
    assert.throws(() => recycle(db, { ...input, ids: ['other', 'old'] }, undefined, () => false), conflict)
    const items = remove()
    assert.equal(items.length, 1)
    assert.equal(items[0].id, 'old')
    assert.equal(items[0].kind, 'channel')
    assert.throws(() => remove(), conflict)
    assert.equal(db.prepare('SELECT * FROM channel_tasks').all().length, 2)
    assert.equal(db.prepare('SELECT * FROM core_tasks').all().length, 2)
    assert.deepEqual(
      recycle(db, { action: 'restore', batch: String(items[0].batch) }, undefined, () => false),
      []
    )
    assert.equal(db.prepare('SELECT * FROM core_channels').all().length, 2)
  } finally {
    db.close()
  }
})
