import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createApiStore } from './apiStore.mts'

// A conflicting index makes SQLite reject the last table in each DDL batch.
// Inspect the file from a new connection to catch durable partial installs.
for (const [conflict, first] of [
  ['core_receipts', 'desktop_preferences'],
  ['core_deferred_events', 'core_events'],
  ['core_terminal', 'core_recycle'],
]) {
  test(`schema batch rolls back on ${conflict} conflict and reopens without losing data`, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'neko-schema-'))
    const file = path.join(dir, 'orchestration.sqlite')
    const store = createApiStore(file)
    t.after(async () => {
      await store.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const seed = new DatabaseSync(file)
    try {
      seed.exec(`CREATE TABLE previous(value TEXT);
        INSERT INTO previous VALUES('retained');
        CREATE INDEX ${conflict} ON previous(value);`)
    } finally {
      seed.close()
    }
    await assert.rejects(store.open(), new RegExp(conflict))
    const db = new DatabaseSync(file)
    try {
      assert.equal(db.prepare('SELECT value FROM previous').get()?.value, 'retained')
      assert.equal(db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(first), undefined)
      db.exec(`DROP INDEX ${conflict}`)
    } finally {
      db.close()
    }
    await store.open()
    store.uiPreferences({ key: 'neko:last-channel', value: 'saved' })
    await store.close()
    await store.open()
    assert.deepEqual(store.uiPreferences(undefined), { values: { 'neko:last-channel': 'saved' } })
  })
}
