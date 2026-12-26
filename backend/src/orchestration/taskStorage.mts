import { required } from '../required.mjs'
type FileMap = Record<string, unknown>
type View = {
  documents?: FileMap
  gitMerges?: FileMap[]
  project?: { source?: FileMap }
  attempts?: { files?: FileMap }[]
}
type StorageInput = {
  id: string
  orchestration: View & { events?: unknown[]; invocations?: { id: string }[] }
}
import { storedText } from '../required.mjs'
import type { SqlStore } from '../contracts.mjs'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

// Durable revisions keep old idempotency responses readable without duplicating their payloads.
export function installTaskStorage(db: SqlStore) {
  db.exec(`CREATE TABLE IF NOT EXISTS core_events(
   task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
   seq INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(task_id,seq)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS core_invocation_history(
   task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
   call_id TEXT NOT NULL,revision TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(task_id,call_id,revision)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS core_task_objects(
   digest TEXT PRIMARY KEY,body TEXT NOT NULL) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS core_deferred_events(
   seq INTEGER PRIMARY KEY,task_id TEXT NOT NULL,kind TEXT NOT NULL,at TEXT NOT NULL,reason TEXT NOT NULL);`)
}
function objects(db: SqlStore) {
  const insert = db.prepare('INSERT OR IGNORE INTO core_task_objects(digest,body) VALUES(?,?)')
  return (value: FileMap) => {
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.entries(value).map(([name, text]) => {
        if (typeof text !== 'string' || text.length < 512) return [name, text]
        const body = JSON.stringify(text),
          key = hash(body)
        insert.run(key, body)
        return [name, { $object: key }]
      })
    )
  }
}
function files(state: View, transform: (value: FileMap) => FileMap) {
  if (Array.isArray(state.gitMerges)) state.gitMerges = state.gitMerges.map(transform)
  if (state.documents) state.documents = transform(state.documents)
  if (state.project?.source) state.project = { ...state.project, source: transform(state.project.source) }
  if (Array.isArray(state.attempts))
    state.attempts = state.attempts.map((item) =>
      item.files ? { ...item, files: transform(item.files) } : item
    )
}
export function packTask(db: SqlStore, task: StorageInput) {
  return encodeTask(db, task, false)
}
function encodeTask(db: SqlStore, task: StorageInput, replay: boolean) {
  const s: StorageInput['orchestration'] & Record<string, unknown> = { ...task.orchestration }
  if (!Array.isArray(s.events) || !Array.isArray(s.invocations)) return JSON.stringify(task)
  const previous = db
    .prepare('SELECT coalesce(max(seq),0) AS last FROM core_events WHERE task_id=?')
    .get(task.id)
  const last = previous?.last
  if (typeof last !== 'number') throw Error('无法读取任务事件序号')
  if (!replay && last > s.events.length) throw new Error('任务版本落后，不能覆盖已有事件。')
  const append = db.prepare('INSERT INTO core_events VALUES(?,?,?)')
  if (!replay)
    for (let i = last; i < s.events.length; i++) append.run(task.id, i + 1, JSON.stringify(s.events[i]))
  const length = s.events.length
  delete s.events
  const save = db.prepare('INSERT OR IGNORE INTO core_invocation_history VALUES(?,?,?,?)')
  s.invocations = s.invocations.map((call) => {
    const body = JSON.stringify(call),
      revision = hash(body)
    save.run(task.id, call.id, revision, body)
    return { id: call.id, revision }
  })
  files(s, objects(db))
  const segments: Record<string, string> = {}
  const saveObject = db.prepare('INSERT OR IGNORE INTO core_task_objects(digest,body) VALUES(?,?)')
  for (const name of [
    'outputs',
    'replans',
    'decisions',
    'attempts',
    'project',
    'documents',
    'gitMerges',
    'evidence',
    'reviews',
    'repairs',
    'plan',
  ]) {
    if (s[name] === undefined) continue
    const data = JSON.stringify(s[name])
    if (data.length < 2048) continue
    segments[name] = hash(data)
    saveObject.run(segments[name], data)
    delete s[name]
  }
  return JSON.stringify({ ...task, orchestration: s, _storage: { format: 1, length, segments } })
}

export function unpackTask(db: SqlStore, body: string) {
  const task = JSON.parse(body)
  if (!task._storage) return task
  const s = task.orchestration
  if (task._storage.format !== 1) throw Error('任务数据版本无法读取。')
  s.events = db
    .prepare('SELECT body FROM core_events WHERE task_id=? AND seq<=? ORDER BY seq')
    .all(task.id, task._storage.length)
    .map((r) => JSON.parse(storedText(r.body)))
  if (s.events.length !== task._storage.length) throw Error('任务事件缺失，已停止执行。')
  const revision = db.prepare(
    'SELECT body FROM core_invocation_history WHERE task_id=? AND call_id=? AND revision=?'
  )
  s.invocations = s.invocations.map((ref: { id: string; revision: string }) => {
    const item = revision.get(task.id, ref.id, ref.revision)
    if (!item || hash(storedText(item.body)) !== ref.revision) throw Error('模型调用记录不完整。')
    return JSON.parse(storedText(item.body))
  })
  const read = db.prepare('SELECT body FROM core_task_objects WHERE digest=?')
  for (const [key, digest] of Object.entries(task._storage.segments ?? {})) {
    const segment = read.get(storedText(digest))
    if (!segment || hash(storedText(segment.body)) !== digest || key in s)
      throw Error('任务分段内容校验失败。')
    s[key] = JSON.parse(storedText(segment.body))
  }
  files(s, (value: FileMap) =>
    Object.fromEntries(
      Object.entries(value).map(([key, entry]) => {
        if (
          !entry ||
          typeof entry !== 'object' ||
          !('$object' in entry) ||
          typeof entry.$object !== 'string' ||
          !entry.$object
        )
          return [key, entry]
        const obj = read.get(entry.$object)
        if (!obj || hash(storedText(obj.body)) !== entry.$object) throw Error('任务文件内容校验失败。')
        return [key, JSON.parse(storedText(obj.body))]
      })
    )
  )
  delete task._storage
  return task
}

// Old databases are upgraded in a single transaction. A stale idempotency
// response is packed only when it refers to the same immutable event prefix.
export function migrateTaskStorage(db: SqlStore) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_storage_migrations'").get()) return
  db.exec('BEGIN IMMEDIATE')
  try {
    const update = db.prepare('UPDATE core_tasks SET body=? WHERE id=?')
    const replay = db.prepare('UPDATE core_commands SET response=? WHERE scope=?')
    const tasks = db.prepare('SELECT id FROM core_tasks').all()
    const lookup = db.prepare('SELECT body FROM core_tasks WHERE id=?')
    const commands = db.prepare('SELECT scope FROM core_commands').all()
    const request = db.prepare('SELECT response FROM core_commands WHERE scope=?')
    const prefix = db.prepare('SELECT body FROM core_events WHERE task_id=? ORDER BY seq LIMIT ?')
    function convert(body: string, prior: boolean) {
      const raw = JSON.parse(body)
      if (raw._storage) return
      const s = raw.orchestration
      if (
        !Array.isArray(s?.events) ||
        !Array.isArray(s.invocations) ||
        s.invocations.some((c: { id: string }) => !c?.id)
      )
        return
      if (prior) {
        if (!lookup.get(raw.id)) return
        const saved = prefix.all(raw.id, s.events.length)
        if (
          saved.length !== s.events.length ||
          saved.some((row, i) => row.body !== JSON.stringify(s.events[i]))
        )
          return
      }
      const encoded = encodeTask(db, raw, prior)
      if (!isDeepStrictEqual(raw, unpackTask(db, encoded))) throw Error('旧任务转换校验失败，已中止迁移。')
      return encoded
    }
    for (const { id } of tasks) {
      const encoded = convert(storedText(required(lookup.get(id), 'get').body), false)
      if (encoded) update.run(encoded, id)
    }
    for (const { scope } of commands) {
      const encoded = convert(storedText(required(request.get(scope), 'get').response), true)
      if (encoded) replay.run(encoded, scope)
    }
    db.exec(
      'CREATE TABLE task_storage_migrations(version INTEGER PRIMARY KEY);INSERT INTO task_storage_migrations VALUES(1);COMMIT'
    )
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
