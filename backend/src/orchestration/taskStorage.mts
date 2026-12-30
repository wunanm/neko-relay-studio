import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { JobRecord, SqlStore } from '../contracts.mjs'
import { required, storedText } from '../required.mts'
import { migrateRetention } from './storageMaintenance.mts'
import { type HeaderInput, taskHeader } from './taskHeader.mts'
import { dropEmptyTraining, hasTable, installReferences, verifyReferences } from './taskObjectRefs.mts'

type FileMap = Record<string, unknown>
type View = {
  documents?: FileMap
  gitMerges?: FileMap[]
  project?: { source?: FileMap }
  attempts?: { files?: FileMap }[]
}
type StorageInput = HeaderInput & {
  id: string
  orchestration: View & {
    events?: unknown[]
    invocations?: { id: string; status?: string; terminal?: unknown[]; activity?: unknown[] }[]
  }
}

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

function objectWriter(db: SqlStore) {
  const insert = db.prepare('INSERT OR IGNORE INTO core_task_objects(digest,body) VALUES(?,?)')
  const same = db.prepare('SELECT 1 FROM core_task_objects WHERE digest=? AND body=?')
  const refs = new Set<string>()
  function save(body: string) {
    const key = hash(body)
    if (!refs.has(key)) {
      if (!insert.run(key, body).changes && !same.get(key, body))
        throw Error('任务对象校验失败，已停止保存。')
      refs.add(key)
    }
    return key
  }
  return {
    refs,
    save,
    files(value: FileMap) {
      if (!value || typeof value !== 'object') return value
      return Object.fromEntries(
        Object.entries(value).map(([name, text]) =>
          typeof text !== 'string' || text.length < 512
            ? [name, text]
            : [name, { $object: save(JSON.stringify(text)) }]
        )
      )
    },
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
// A tail is a read-only projection. Even copying it to append an event must
// not let the shortened list replace the persisted prefix.
const incomplete = Symbol('partial task history')
export function packTask(db: SqlStore, task: StorageInput) {
  return encodeTask(db, task, false)
}
// Only live, unkeyed writes use a mutable stream. An idempotency response
// always points to an immutable revision, including its exact original tail.
export function packCurrentTask(db: SqlStore, task: StorageInput, replayable: boolean) {
  if (!db.isTransaction) throw Error('更新任务流需要写事务。')
  if (replayable) db.prepare('DELETE FROM core_call_streams WHERE task_id=?').run(task.id)
  return encodeTask(db, task, false, !replayable)
}
function encodeTask(db: SqlStore, task: StorageInput, replay: boolean, live = false) {
  if ('_storage' in task || incomplete in task) throw Error('任务摘要不能覆盖完整记录。')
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
  const same = db.prepare(
    'SELECT 1 FROM core_invocation_history WHERE task_id=? AND call_id=? AND revision=? AND body=?'
  )
  const streams: string[] = []
  s.invocations = s.invocations.map((call) => {
    const { terminal, activity, ...base } = call
    const streaming =
      live && call.status === 'running' && (Array.isArray(terminal) || Array.isArray(activity))
    const body = JSON.stringify(streaming ? base : call),
      revision = hash(body)
    if (!save.run(task.id, call.id, revision, body).changes && !same.get(task.id, call.id, revision, body))
      throw Error('模型调用记录不完整。')
    if (streaming) {
      const payload = JSON.stringify({ terminal, activity })
      streams.push(call.id)
      db.prepare(`INSERT INTO core_call_streams VALUES(?,?,?,?,?)
        ON CONFLICT(task_id,call_id) DO UPDATE SET revision=excluded.revision,digest=excluded.digest,body=excluded.body
        WHERE revision<>excluded.revision OR digest<>excluded.digest`).run(
        task.id,
        call.id,
        revision,
        hash(payload),
        payload
      )
      return { id: call.id, revision, stream: true }
    }
    return { id: call.id, revision }
  })
  if (live)
    db.prepare(
      'DELETE FROM core_call_streams WHERE task_id=? AND call_id NOT IN (SELECT value FROM json_each(?))'
    ).run(task.id, JSON.stringify(streams))
  const objects = objectWriter(db)
  files(s, objects.files)
  const segments: Record<string, string> = {}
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
    segments[name] = objects.save(data)
    delete s[name]
  }
  const frame = { ...task, orchestration: s, _storage: { format: 1, length, segments } }
  const root = objects.save(JSON.stringify({ frame, refs: [...objects.refs] }))
  return taskHeader(task, root, length)
}

export function readEvents(db: SqlStore, id: string, length: number, tail?: number) {
  const start = tail === undefined ? 0 : Math.max(0, length - tail)
  if (start === length) return []
  const events = db
    .prepare('SELECT body FROM core_events WHERE task_id=? AND seq>? AND seq<=? ORDER BY seq')
    .all(id, start, length)
    .map((r) => JSON.parse(storedText(r.body)))
  if (events.length !== length - start) throw Error('任务事件缺失，已停止执行。')
  return events
}

// Keep the selected snapshot and its blobs in the same WAL read transaction,
// even if a different process publishes a new version and collects old objects.
export function readStoredTask<T>(db: SqlStore, id: string, parse: (body: string) => T) {
  const own = !db.isTransaction
  if (own) db.exec('BEGIN')
  try {
    const row = db.prepare('SELECT body FROM core_tasks WHERE id=?').get(id)
    const result = row && parse(storedText(row.body))
    if (own) db.exec('COMMIT')
    return result
  } catch (error) {
    if (own && db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

// Hash once when saving. Offline checks stream each stored digest only once,
// including orphan objects and previous invocations still waiting for GC.
export function unpackTask(
  db: SqlStore,
  body: string,
  options: { eventsTail?: number; audit?: boolean } = {}
) {
  const header = JSON.parse(body)
  if (!header._storage) {
    if (
      options.eventsTail !== undefined &&
      Array.isArray(header.orchestration?.events) &&
      options.eventsTail < header.orchestration.events.length
    ) {
      header[incomplete] = true
      header.orchestration.events = options.eventsTail
        ? header.orchestration.events.slice(-options.eventsTail)
        : []
    }
    return header
  }
  const read = db.prepare('SELECT body FROM core_task_objects WHERE digest=?')
  const root = header._storage.root
  const envelope = header._storage.format === 2 && read.get(storedText(root))
  if (header._storage.format === 2 && !envelope) throw Error('任务分段内容校验失败。')
  const manifest = envelope && JSON.parse(storedText(envelope.body))
  const task = manifest ? manifest.frame : header
  if (
    task?.id !== header.id ||
    task?._storage?.format !== 1 ||
    task._storage.length !== header._storage.length
  )
    throw Error('任务数据版本无法读取。')
  const s = task.orchestration
  s.events = readEvents(db, task.id, task._storage.length, options.eventsTail)
  if (s.events.length !== task._storage.length) task[incomplete] = true
  const revision = db.prepare(
    'SELECT body FROM core_invocation_history WHERE task_id=? AND call_id=? AND revision=?'
  )
  s.invocations = s.invocations.map((ref: { id: string; revision: string; stream?: boolean }) => {
    const item = revision.get(task.id, ref.id, ref.revision)
    if (!item) throw Error('模型调用记录不完整。')
    const call = JSON.parse(storedText(item.body))
    if (!ref.stream) return call
    const stream = db
      .prepare('SELECT digest,body FROM core_call_streams WHERE task_id=? AND call_id=? AND revision=?')
      .get(task.id, ref.id, ref.revision)
    if (!stream || hash(storedText(stream.body)) !== stream.digest) throw Error('任务流记录缺失或损坏。')
    const payload = JSON.parse(storedText(stream.body))
    if (
      !payload ||
      Object.keys(payload).some((k) => !['activity', 'terminal'].includes(k) || !Array.isArray(payload[k]))
    )
      throw Error('任务流记录缺失或损坏。')
    return { ...call, ...payload }
  })
  const refs = options.audit && manifest ? new Set<string>() : undefined
  for (const [key, digest] of Object.entries(task._storage.segments ?? {})) {
    const segment = read.get(storedText(digest))
    if (!segment || key in s) throw Error('任务分段内容校验失败。')
    refs?.add(storedText(digest))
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
        refs?.add(entry.$object)
        if (!obj) throw Error('任务文件内容校验失败。')
        return [key, JSON.parse(storedText(obj.body))]
      })
    )
  )
  delete task._storage
  if (
    refs &&
    (!Array.isArray(manifest.refs) ||
      manifest.refs.length !== refs.size ||
      !manifest.refs.every((digest: string) => refs.delete(digest)) ||
      !isDeepStrictEqual(header, JSON.parse(taskHeader(task, root, s.events.length))))
  )
    throw Error('任务控制头或引用清单损坏。')
  return task
}

function verifyDigests(db: SqlStore) {
  for (const [table, column] of [
    ['core_task_objects', 'digest'],
    ['core_invocation_history', 'revision'],
    ['core_call_streams', 'digest'],
  ]) {
    if (!hasTable(db, table)) continue
    for (const row of db.prepare(`SELECT body,${column} AS digest FROM ${table}`).iterate())
      if (hash(storedText(row.body)) !== row.digest) throw Error('任务数据摘要校验失败。')
  }
}

// Read-only validation also works on pre-migration profile backups.
export function verifyTaskStorage(db: SqlStore, inspect?: (task: JobRecord) => void) {
  verifyDigests(db)
  if (hasTable(db, 'core_tasks')) {
    for (const row of db.prepare('SELECT id,body FROM core_tasks').iterate()) {
      const task = unpackTask(db, storedText(row.body), { audit: true })
      if (task.id !== row.id) throw Error('任务标识不匹配。')
      inspect?.(task)
    }
  }
  if (hasTable(db, 'core_commands')) {
    for (const row of db.prepare('SELECT response FROM core_commands').iterate())
      unpackTask(db, storedText(row.response), { audit: true })
  }
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 2) verifyReferences(db)
}

// Old databases are upgraded in a single transaction. A stale idempotency
// response is packed only when it refers to the same immutable event prefix.
export function migrateTaskStorage(db: SqlStore) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
    if (version > 3) throw Error('数据库版本较新，请升级 Neko 后打开。')
    if (version >= 2) {
      if (!db.prepare('SELECT 1 FROM task_storage_migrations WHERE version=2').get())
        throw Error('任务存储迁移记录缺失。')
      if (version === 2) {
        verifyTaskStorage(db)
        migrateRetention(db)
      } else if (!db.prepare('SELECT 1 FROM task_storage_migrations WHERE version=3').get())
        throw Error('任务存储迁移记录缺失。')
      db.exec('COMMIT')
      return
    }
    verifyDigests(db)
    installReferences(db)
    const update = db.prepare('UPDATE core_tasks SET body=? WHERE id=?')
    const replay = db.prepare('UPDATE core_commands SET response=? WHERE scope=?')
    const tasks = db.prepare('SELECT id FROM core_tasks').all()
    const lookup = db.prepare('SELECT body FROM core_tasks WHERE id=?')
    const commands = db.prepare('SELECT scope FROM core_commands').all()
    const request = db.prepare('SELECT response FROM core_commands WHERE scope=?')
    const prefix = db.prepare('SELECT body FROM core_events WHERE task_id=? ORDER BY seq LIMIT ?')
    function convert(body: string, prior: boolean, expectedId?: string) {
      const raw = unpackTask(db, body, { audit: true })
      if (expectedId !== undefined && raw.id !== expectedId) throw Error('任务标识不匹配，已中止迁移。')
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
      if (!isDeepStrictEqual(raw, unpackTask(db, encoded, { audit: true })))
        throw Error('旧任务转换校验失败，已中止迁移。')
      return encoded
    }
    for (const { id } of tasks) {
      const encoded = convert(storedText(required(lookup.get(id), 'get').body), false, storedText(id))
      if (encoded) update.run(encoded, id)
    }
    for (const { scope } of commands) {
      const encoded = convert(storedText(required(request.get(scope), 'get').response), true)
      if (encoded) replay.run(encoded, scope)
    }
    verifyReferences(db)
    dropEmptyTraining(db)
    db.exec(`CREATE TABLE IF NOT EXISTS task_storage_migrations(version INTEGER PRIMARY KEY);
      INSERT OR IGNORE INTO task_storage_migrations VALUES(1),(2);
      PRAGMA user_version=2;`)
    migrateRetention(db)
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
