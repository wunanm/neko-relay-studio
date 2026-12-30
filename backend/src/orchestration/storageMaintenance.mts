import type { SqlStore } from '../contracts.mjs'
import { collectTaskObjects } from './taskObjectRefs.mts'

// The caller owns the migration transaction. Give existing replies a full
// retention window starting at upgrade, independent of untrusted task dates.
export function migrateRetention(db: SqlStore) {
  db.exec(`ALTER TABLE core_commands ADD COLUMN created_at TEXT;
   UPDATE core_commands SET created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
   CREATE INDEX commands_by_age ON core_commands(created_at,scope);
   CREATE TABLE core_expired_commands(scope TEXT PRIMARY KEY,fingerprint TEXT NOT NULL) WITHOUT ROWID;
   CREATE TABLE core_call_streams(
     task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
     call_id TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL,
     PRIMARY KEY(task_id,call_id)) WITHOUT ROWID;
   CREATE INDEX deferred_by_age ON core_deferred_events(at);
   INSERT INTO task_storage_migrations VALUES(3);
   PRAGMA user_version=3;`)
}

export function checkExpiredCommand(db: SqlStore, scope: string, fingerprint: string | null) {
  const old = db.prepare('SELECT fingerprint FROM core_expired_commands WHERE scope=?').get(scope)
  if (!old) return
  const same = old.fingerprint === fingerprint
  throw Object.assign(Error(same ? '此请求已处理，原响应已过期。请查看任务记录。' : '幂等键已用于其他请求'), {
    status: 409,
    code: same ? 'IDEMPOTENCY_EXPIRED' : 'IDEMPOTENCY_KEY_REUSED',
  })
}

// Never delete a receipt, a writeback or the only record of a consumed key.
// Restrict retirement to terminal tasks, with no uncertain or open ledger rows.
const checkpoints = new WeakMap<SqlStore, [string, string]>()
function expireResponses(db: SqlStore, cutoff: string, end: number) {
  const [age, key] = checkpoints.get(db) ?? ['', '']
  // Page over protected rows as well, so an old unpaid backlog cannot hold the writer lock.
  const old = db.prepare(`SELECT scope,created_at FROM core_commands
    WHERE (created_at,scope)>(?,?) AND created_at<? ORDER BY created_at,scope LIMIT 100`)
  // Check the current task, never the older command snapshot. The compact
  // header has no reservations, so consult just its manifest (or legacy body).
  // Materialize the settled call IDs at most once per candidate, not per turn.
  const eligible = db.prepare(`WITH candidate AS (
    SELECT c.fingerprint,t.id,t.body FROM core_commands c
    JOIN core_tasks t ON t.id=json_extract(c.response,'$.id')
    WHERE c.scope=? AND c.fingerprint IS NOT NULL
      AND json_extract(t.body,'$.orchestration.status') IN ('completed','failed','cancelled','rejected')
      AND NOT EXISTS(SELECT 1 FROM core_writebacks w WHERE w.task_id=t.id)
  ), quota AS MATERIALIZED (
    SELECT json_extract(r.value,'$.invocationId') AS call FROM candidate t
    LEFT JOIN core_task_objects o ON o.digest=json_extract(t.body,'$._storage.root')
    JOIN json_each(CASE WHEN json_extract(t.body,'$._storage.format')=2
      THEN json_extract(o.body,'$.frame.orchestration.reservations')
      ELSE json_extract(t.body,'$.orchestration.reservations') END) r
    GROUP BY 1 HAVING count(*)=1 AND json_extract(r.value,'$.unit')='calls'
      AND json_extract(r.value,'$.status')='settled' AND json_extract(r.value,'$.actualAmount')=1
  )
  SELECT t.fingerprint FROM candidate t WHERE NOT EXISTS(
    SELECT 1 FROM core_ledger l WHERE l.task_id=t.id AND l.phase NOT IN ('released','reconciled')
      AND (CASE WHEN l.phase='usage_recorded' AND json_valid(l.snapshot) THEN
        l.input_tokens>=0 AND l.output_tokens>=0 AND l.grant_id IS NULL
        AND l.reserved_micros IS NULL AND l.estimate_micros IS NULL
        AND json_extract(l.snapshot,'$.quote') IS NULL
        AND json_extract(l.snapshot,'$.resolveBy') IS NULL
        AND json_extract(l.snapshot,'$.sessionRemainder') IS NULL
        -- Consultations have no reservations. For engine calls a zero field
        -- alone must never override a live or monetary booking.
        AND (json_extract(l.snapshot,'$.billedMicros') IS NULL
          OR (json_type(l.snapshot,'$.billedMicros')='integer'
            AND json_extract(l.snapshot,'$.billedMicros')=0))
        AND (l.invocation_id IN (SELECT call FROM quota)
          OR (json_extract(l.snapshot,'$.kind')='consultation'
            AND json_extract(l.snapshot,'$.billedMicros')=0))
      END) IS NOT TRUE)`)
  const archive = db.prepare('INSERT INTO core_expired_commands(scope,fingerprint) VALUES(?,?)')
  const release = db.prepare('DELETE FROM core_commands WHERE scope=?')
  let count = 0
  const rows = old.all(age, key, cutoff)
  for (const row of rows) {
    if (performance.now() >= end) return count
    const record = eligible.get(row.scope)
    if (record) {
      archive.run(row.scope, record.fingerprint)
      release.run(row.scope)
      count++
    }
    checkpoints.set(db, [String(row.created_at), String(row.scope)])
  }
  if (rows.length < 100) checkpoints.delete(db)
  return count
}

const day = 86400000
export function maintainStorage(db: SqlStore, now = new Date()) {
  if (db.isTransaction) throw Error('请在任务事务结束后执行回收。')
  const end = performance.now() + 50
  const cutoff = (days: number) => new Date(now.getTime() - days * day).toISOString()
  db.exec('BEGIN IMMEDIATE')
  let commands = 0,
    events = 0
  try {
    commands = expireResponses(db, cutoff(7), end)
    if (performance.now() < end) {
      events = Number(
        db
          .prepare(`DELETE FROM core_deferred_events WHERE seq IN
      (SELECT seq FROM core_deferred_events WHERE at < ? LIMIT 500)`)
          .run(cutoff(30)).changes
      )
      events += Number(
        db
          .prepare(`DELETE FROM core_deferred_events WHERE seq IN
      (SELECT seq FROM core_deferred_events ORDER BY seq DESC LIMIT 500 OFFSET 1000)`)
          .run().changes
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    checkpoints.delete(db)
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
  const objects = performance.now() < end ? collectTaskObjects(db, now, end) : 0
  return { commands, events, objects }
}
