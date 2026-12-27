import type { SqlStore } from '../contracts.mjs'

// The current task and every unexpired idempotency key are independent roots.
// UPDATE replaces a root, DELETE releases it through the FK; both share the
// transaction that publishes the new snapshot. References include nested files.
export function installReferences(db: SqlStore) {
  db.exec(`CREATE TABLE core_task_object_refs(
      task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE,
      digest TEXT NOT NULL,
      PRIMARY KEY(task_id,digest)) WITHOUT ROWID;
    CREATE INDEX object_refs_by_digest ON core_task_object_refs(digest);
    CREATE TABLE core_command_object_refs(
      scope TEXT NOT NULL REFERENCES core_commands(scope) ON DELETE CASCADE,
      digest TEXT NOT NULL,
      PRIMARY KEY(scope,digest)) WITHOUT ROWID;
    CREATE INDEX command_refs_by_digest ON core_command_object_refs(digest);
    CREATE TABLE core_object_gc(id INTEGER PRIMARY KEY CHECK(id=1),day TEXT NOT NULL);`)
  for (const [table, source, key, column, owner] of roots) {
    const manifest = `json_extract(NEW.${column},'$._storage.root')`
    for (const event of ['INSERT', 'UPDATE']) {
      db.exec(`CREATE TRIGGER sync_${table}_${event} AFTER ${event} ON ${source}
        BEGIN
          ${event === 'UPDATE' ? `DELETE FROM ${table} WHERE ${key}=OLD.${owner};` : ''}
          SELECT RAISE(ABORT, 'Invalid task storage manifest') WHERE json_extract(NEW.${column},'$._storage') IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM core_task_objects WHERE digest=${manifest} AND json_extract(NEW.${column},'$._storage.format')=2);
          INSERT INTO ${table}(${key}, digest)
          SELECT NEW.${owner}, digest FROM core_task_objects WHERE digest=${manifest}
          UNION ALL
          SELECT NEW.${owner}, j.value FROM core_task_objects o,json_each(o.body,'$.refs') j WHERE o.digest=${manifest};
        END;`)
    }
  }
}
const roots = [
  ['core_task_object_refs', 'core_tasks', 'task_id', 'body', 'id'],
  ['core_command_object_refs', 'core_commands', 'scope', 'response', 'scope'],
] as const

export function hasTable(db: SqlStore, table: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
}

// A database previously used by the experimental trainer is not disposable.
export function dropEmptyTraining(db: SqlStore) {
  const tables = ['core_networks', 'core_network_priors', 'core_neural_examples']
  if (tables.some((table) => hasTable(db, table) && db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()))
    return
  for (const table of tables) db.exec(`DROP TABLE IF EXISTS ${table}`)
}

// SQLite builds need not support DELETE ... LIMIT. Claim the day and delete
// at most one batch together, so a crash rolls both operations back.
export function collectTaskObjects(db: SqlStore, now = new Date()) {
  const day = now.toISOString().slice(0, 10)
  if (db.isTransaction) throw Error('请在任务事务结束后执行回收。')
  db.exec('BEGIN IMMEDIATE')
  try {
    let removed = 0
    if (
      db
        .prepare(`INSERT INTO core_object_gc VALUES(1,?)
        ON CONFLICT(id) DO UPDATE SET day=excluded.day WHERE day<excluded.day`)
        .run(day).changes
    ) {
      removed = Number(
        db
          .prepare(`DELETE FROM core_task_objects WHERE digest IN (
        SELECT o.digest FROM core_task_objects o
        WHERE NOT EXISTS(SELECT 1 FROM core_task_object_refs r WHERE r.digest=o.digest)
          AND NOT EXISTS(SELECT 1 FROM core_command_object_refs c WHERE c.digest=o.digest)
        LIMIT 500)`)
          .run().changes
      )
    }
    db.exec('COMMIT')
    return removed
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function verifyReferences(db: SqlStore) {
  for (const [table, source, key, column, owner] of roots) {
    const invalid = db
      .prepare(`WITH manifest AS (
        SELECT ${owner} AS id,json_extract(${column},'$._storage.root') AS digest
        FROM ${source} WHERE json_extract(${column},'$._storage') IS NOT NULL),
      expected AS (
        SELECT id,digest FROM manifest
        UNION ALL SELECT m.id,j.value FROM manifest m JOIN core_task_objects o ON o.digest=m.digest,json_each(o.body,'$.refs') j),
      missing AS (SELECT * FROM expected EXCEPT SELECT ${key},digest FROM ${table}),
      extra AS (SELECT ${key},digest FROM ${table} EXCEPT SELECT * FROM expected)
      SELECT 1 FROM missing UNION ALL SELECT 1 FROM extra LIMIT 1`)
      .get()
    if (invalid) throw Error('任务引用索引校验失败。')
  }
}
