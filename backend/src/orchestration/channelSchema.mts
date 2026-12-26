import type { JobRecord, SqlStore } from '../contracts.mjs'
export function installRoom(db: SqlStore) {
  db.exec(`CREATE TABLE IF NOT EXISTS core_room(
 seq INTEGER PRIMARY KEY,task_id TEXT REFERENCES core_tasks(id) ON DELETE CASCADE,
 id TEXT UNIQUE NOT NULL,peer TEXT NOT NULL,thread TEXT,sender TEXT NOT NULL,target TEXT,kind TEXT NOT NULL,
 quote TEXT,text TEXT NOT NULL,at TEXT NOT NULL,cards INTEGER NOT NULL DEFAULT 0,
 channel_id TEXT NOT NULL REFERENCES core_channels(id) ON DELETE CASCADE,profile TEXT,hidden INTEGER NOT NULL DEFAULT 0)`)
}
export function upgradeRoom(db: SqlStore) {
  const columns = db.prepare('PRAGMA table_info(core_room)').all()
  const hasChannel = columns.some((column) => column.name === 'channel_id')
  const cascade = db
    .prepare('PRAGMA foreign_key_list(core_room)')
    .all()
    .some((key) => key.from === 'channel_id' && key.on_delete === 'CASCADE')
  const migrate = columns.length && (!hasChannel || !cascade)
  if (migrate) db.exec('ALTER TABLE core_room RENAME TO old_v4_room')
  installRoom(db)
  if (migrate) {
    const channel = hasChannel ? 'channel_id' : 'task_id'
    const profile = columns.some((column) => column.name === 'profile') ? 'profile' : 'NULL'
    db.exec(`INSERT INTO core_room SELECT seq,task_id,id,peer,thread,sender,target,kind,quote,text,at,cards,${channel},${profile},0
 FROM old_v4_room; DROP TABLE old_v4_room;`)
  }
  db.exec(`CREATE INDEX IF NOT EXISTS room_by_task ON core_room(task_id,peer,seq);
 CREATE INDEX IF NOT EXISTS room_by_channel ON core_room(channel_id,peer,seq);`)
}

// Rebuild once during upgrade. Subsequent list reads are O(channels), independent
// of ledger length. Triggers participate in the same transaction as settlement.
function adjust(row: string, sign: number) {
  const scope =
    'coalesce(json_extract(' +
    row +
    ".snapshot,'$.channelId'),(SELECT channel_id FROM legacy_chat_scope WHERE invocation_id=" +
    row +
    '.invocation_id))'
  return `INSERT INTO channel_usage
 SELECT ${scope},${sign},${sign}*(coalesce(${row}.input_tokens,0)+coalesce(${row}.output_tokens,0)),
 ${sign}*(${row}.input_tokens IS NULL OR ${row}.output_tokens IS NULL),
 ${sign}*(json_extract(${row}.snapshot,'$.billedMicros') IS NULL)
 WHERE ${row}.phase!='released' AND ${scope} IS NOT NULL
 ON CONFLICT(channel_id) DO UPDATE SET calls=calls+excluded.calls,tokens=tokens+excluded.tokens,
 missing=missing+excluded.missing,unknown=unknown+excluded.unknown;`
}
export function installUsage(db: SqlStore) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_usage'").get()) return
  db.exec(`CREATE TABLE legacy_chat_scope(invocation_id TEXT PRIMARY KEY,channel_id TEXT NOT NULL);
 INSERT INTO legacy_chat_scope SELECT l.invocation_id,m.channel_id FROM core_room m
 JOIN core_ledger l ON l.invocation_id='chat-'||m.id
 WHERE m.peer='' AND m.target IS NOT NULL AND json_extract(l.snapshot,'$.channelId') IS NULL;
 CREATE TABLE channel_usage(channel_id TEXT PRIMARY KEY,calls INTEGER,tokens INTEGER,missing INTEGER,unknown INTEGER);
 INSERT INTO channel_usage SELECT coalesce(json_extract(l.snapshot,'$.channelId'),s.channel_id) AS scope,
 count(*),sum(coalesce(input_tokens,0)+coalesce(output_tokens,0)),
 count(*) FILTER(WHERE input_tokens IS NULL OR output_tokens IS NULL),
 count(*) FILTER(WHERE json_extract(snapshot,'$.billedMicros') IS NULL)
 FROM core_ledger l LEFT JOIN legacy_chat_scope s USING(invocation_id)
 WHERE phase!='released' AND scope IS NOT NULL GROUP BY scope;
 CREATE TRIGGER chat_usage_new AFTER INSERT ON core_ledger BEGIN ${adjust('NEW', 1)} END;
 CREATE TRIGGER chat_usage_edit AFTER UPDATE ON core_ledger BEGIN ${adjust('OLD', -1)} ${adjust('NEW', 1)} END;
 CREATE TRIGGER chat_usage_remove AFTER DELETE ON core_ledger BEGIN ${adjust('OLD', -1)} END;`)
}

export function deliver(db: SqlStore, task: JobRecord) {
  if (task.orchestration.status !== 'completed' || !task.channelId) return
  const summary = task.orchestration.documents?.['result.md']
  const text = typeof summary === 'string' ? summary.trim().slice(0, 240) : ''
  const key = `delivery-${task.id}`
  const inserted = db
    .prepare(`INSERT OR IGNORE INTO core_room(task_id,channel_id,id,peer,sender,kind,text,at,profile)
 SELECT task_id,channel_id,?,'','system','delivery',?,?,? FROM channel_tasks WHERE task_id=?`)
    .run(
      key,
      text,
      task.updatedAt,
      JSON.stringify({
        delivery: {
          id: task.id,
          title: task.title,
          files: Object.keys(task.orchestration.documents ?? {}).length,
        },
      }),
      task.id
    )
  if (inserted.changes) {
    db.prepare('UPDATE core_channels SET updated=? WHERE id=?').run(task.updatedAt, task.channelId)
    return key
  }
}
