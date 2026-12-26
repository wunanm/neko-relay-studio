import { createHash } from 'node:crypto'
import type { JobRecord, SqlStore, StepSpec } from '../contracts.mjs'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

function taskMeta(task: JobRecord) {
  const s = task.orchestration
  const nodes = s.plan?.nodes ?? []
  const member = (node: StepSpec) =>
    node && (s.handoffs?.[node.id]?.to ?? s.assignments?.[node.id] ?? node.selection?.pinned)
  const smart = s.mode === 'smart'
  return [
    task.id,
    task.title ?? null,
    task.workspacePath ?? null,
    JSON.stringify(s.teamIds ?? null),
    member(nodes[0]) ?? (smart ? null : (s.selection?.candidates?.[0] ?? null)),
    nodes.length > 1 ? (member(nodes[nodes.length - 1]) ?? null) : null,
    smart ? 'smart' : s.project ? (s.plan?.strategy ?? null) : null,
    s.status ?? null,
    task.updatedAt ?? null,
  ]
}

export function indexTask(db: SqlStore, task: JobRecord) {
  const command = task.command ?? '',
    result = task.orchestration.documents?.['result.md'] ?? ''
  const key = digest(JSON.stringify([command, result]))
  const existing = db.prepare('SELECT rowid,searchKey FROM core_task_index WHERE id=?').get(task.id)
  db.prepare(`INSERT INTO core_task_index VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
  title=excluded.title,workspacePath=excluded.workspacePath,teamIds=excluded.teamIds,author=excluded.author,
  reviewer=excluded.reviewer,strategy=excluded.strategy,status=excluded.status,updatedAt=excluded.updatedAt,searchKey=excluded.searchKey`).run(
    ...taskMeta(task),
    key
  )
  if (existing?.searchKey === key) return
  if (existing) db.prepare('DELETE FROM task_search WHERE rowid=?').run(existing.rowid)
  db.prepare(
    'INSERT INTO task_search(rowid,request,result) SELECT rowid,?,? FROM core_task_index WHERE id=?'
  ).run(command, result, task.id)
}

export function installSearch(db: SqlStore, parse: (arg1: unknown) => JobRecord) {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='core_task_index'").get()) {
      db.exec(`CREATE TABLE core_task_index(id TEXT PRIMARY KEY REFERENCES core_tasks(id) ON DELETE CASCADE,
    title TEXT,workspacePath TEXT,teamIds TEXT,author TEXT,reviewer TEXT,strategy TEXT,status TEXT,updatedAt TEXT,searchKey TEXT);
    CREATE INDEX task_date ON core_task_index(updatedAt DESC);
    CREATE INDEX task_status ON core_task_index(status,updatedAt DESC);
    CREATE VIRTUAL TABLE task_search USING fts5(request,result,tokenize='trigram');
    CREATE TRIGGER task_index_delete AFTER DELETE ON core_task_index BEGIN DELETE FROM task_search WHERE rowid=OLD.rowid; END;
    CREATE VIRTUAL TABLE message_search USING fts5(text,tokenize='trigram');
    INSERT INTO message_search(rowid,text) SELECT seq,text FROM core_room WHERE peer='' AND hidden=0 AND kind<>'withdrawn';
    CREATE TRIGGER message_search_insert AFTER INSERT ON core_room WHEN NEW.peer='' AND NEW.hidden=0 AND NEW.kind<>'withdrawn'
    BEGIN INSERT INTO message_search(rowid,text) VALUES(NEW.seq,NEW.text); END;
    CREATE TRIGGER message_search_delete AFTER DELETE ON core_room BEGIN DELETE FROM message_search WHERE rowid=OLD.seq; END;
    CREATE TRIGGER message_search_change AFTER UPDATE OF text,hidden,kind,peer ON core_room BEGIN
     DELETE FROM message_search WHERE rowid=OLD.seq;
     INSERT INTO message_search(rowid,text) SELECT NEW.seq,NEW.text WHERE NEW.peer='' AND NEW.hidden=0 AND NEW.kind<>'withdrawn';
    END;`)
      for (const row of db.prepare('SELECT body FROM core_tasks').iterate()) indexTask(db, parse(row.body))
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}

export function taskList(db: SqlStore) {
  return db
    .prepare(
      'SELECT id,title,workspacePath,teamIds,author,reviewer,strategy,status,updatedAt FROM core_task_index ORDER BY updatedAt DESC'
    )
    .all()
    .map((raw) => {
      const { teamIds, ...row } = raw as {
        id: string
        title: string
        workspacePath: string
        teamIds: string
        author: string | null
        reviewer: string | null
        strategy: string
        status: string
        updatedAt: string
      }
      const team = JSON.parse(teamIds)
      return team ? { ...row, teamIds: team } : row
    })
}

// For one or two characters the trigram tokenizer cannot generate a term.
// Still filter in SQLite and never transfer unrelated text to the JS loop.
function match(table: string, columns: string[], query: string) {
  if (Array.from(query).length >= 3 && !query.includes('\0'))
    return { sql: `${table} MATCH ?`, args: [`"${query.replaceAll('"', '""')}"`] }
  return {
    sql: `(${columns.map((c) => `instr(lower(${c}),lower(?))>0`).join(' OR ')})`,
    args: columns.map(() => query),
  }
}
function excerpt(text: string, query: string, lead: number, tail: number) {
  const at = text.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return
  const start = Math.max(0, at - lead),
    end = Math.min(text.length, at + query.length + tail)
  return { start, end, text: text.slice(start, end) }
}
export function searchChannels(db: SqlStore, query: string) {
  const { sql, args } = match('message_search', ['m.text'], query)
  const rows = db
    .prepare(`SELECT m.channel_id channelId,m.id,m.thread,m.text FROM message_search JOIN core_room m ON m.seq=message_search.rowid
 JOIN core_channels c ON c.id=m.channel_id WHERE m.peer='' AND m.hidden=0 AND c.kind='group' AND ${sql} ORDER BY m.seq DESC LIMIT 60`)
    .all(...args) as { text: string; channelId: string; id: string; thread: string | null }[]
  return rows.flatMap((r) => {
    const part = excerpt(r.text, query, 16, 26)
    return part ? [{ ...r, text: part.text }] : []
  })
}
export function searchTasks(db: SqlStore, query: string) {
  const tasks = match('task_search', ['request', 'result'], query)
  const matches = new Map()
  for (const row of db
    .prepare(
      `SELECT i.id,f.request,f.result FROM task_search f JOIN core_task_index i ON i.rowid=f.rowid WHERE ${tasks.sql} ORDER BY i.rowid`
    )
    .iterate(...tasks.args) as Iterable<{ id: string; request: string; result: string }>) {
    for (const [source, raw] of [
      ['交付', row.result],
      ['需求', row.request],
    ]) {
      const part = excerpt(raw, query, 20, 32)
      if (!part) continue
      matches.set(row.id, {
        id: row.id,
        source,
        snippet:
          (part.start ? '…' : '') + part.text.replace(/\s+/g, ' ') + (part.end < raw.length ? '…' : ''),
      })
      break
    }
  }
  const room = match('message_search', ['m.text'], query)
  for (const row of db
    .prepare(`SELECT m.task_id id,m.text FROM message_search JOIN core_room m ON m.seq=message_search.rowid
 WHERE m.task_id IS NOT NULL AND m.peer='' AND m.hidden=0 AND ${room.sql} ORDER BY m.seq DESC`)
    .iterate(...room.args) as Iterable<{ id: string; text: string }>) {
    if (matches.has(row.id)) continue
    const part = excerpt(row.text, query, 20, 32)
    if (part) matches.set(row.id, { id: row.id, source: '工友群', snippet: part.text })
  }
  return [...matches.values()]
}
