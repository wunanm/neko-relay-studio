import path from 'node:path'
import type { SqlStore } from './contracts.mjs'
import { profileKey, readLegacy, withSettingsDatabase } from './settings.mts'
import { httpError } from './storage.mts'

function install(db: SqlStore) {
  db.exec(`CREATE TABLE IF NOT EXISTS core_project_sources(
    profile TEXT PRIMARY KEY, legacy_hash TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS core_project_index(
    profile TEXT NOT NULL, root TEXT NOT NULL, version INTEGER NOT NULL,
    details TEXT NOT NULL CHECK(json_valid(details)), PRIMARY KEY(profile,root)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS core_project_memory(
    profile TEXT NOT NULL, root TEXT NOT NULL, position INTEGER NOT NULL,
    note TEXT NOT NULL CHECK(json_valid(note)), PRIMARY KEY(profile,root,position)
  ) STRICT`)
}

function replace(
  db: SqlStore,
  profile: string,
  {
    root,
    notes = [],
    version = 0,
    ...details
  }: { root: string; notes?: { text: string }[]; version?: number; [key: string]: unknown }
) {
  if (
    typeof root !== 'string' ||
    !root ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    !Array.isArray(notes) ||
    !notes.every((note) => typeof note?.text === 'string')
  )
    throw Error('项目记录格式错误')
  db.prepare(`INSERT INTO core_project_index(profile,root,version,details) VALUES (?,?,?,?)
    ON CONFLICT(profile,root) DO UPDATE SET version=excluded.version,details=excluded.details`).run(
    profile,
    root,
    version,
    JSON.stringify(details)
  )
  db.prepare('DELETE FROM core_project_memory WHERE profile=? AND root=?').run(profile, root)
  const insert = db.prepare('INSERT INTO core_project_memory(profile,root,position,note) VALUES (?,?,?,?)')
  for (const [index, note] of notes.entries()) insert.run(profile, root, index, JSON.stringify(note))
}

function migrated(db: SqlStore, profile: string) {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_project_sources'").get() &&
    db.prepare('SELECT 1 FROM core_project_sources WHERE profile=?').get(profile)
  )
}

// Project notes travel with task backups. Keep the historical JSON untouched
// for older installations; its immutable import marker prevents replays.
export function projectMemory(dataFile: string, file: string) {
  const dbFile = path.join(path.dirname(dataFile), 'orchestration.sqlite')
  const profile = profileKey(dataFile)
  function ready() {
    if (withSettingsDatabase(dbFile, false, (db: SqlStore) => migrated(db, profile))) return true
    const source = readLegacy(file)
    if (!source) return false
    if (!Array.isArray(source.value)) throw Error('项目记录格式错误')
    withSettingsDatabase(dbFile, true, (db: SqlStore) => {
      install(db)
      if (migrated(db, profile)) return
      const seen = new Set()
      for (const row of source.value) {
        if (seen.has(row.root)) throw Error('项目记录重复')
        seen.add(row.root)
        replace(db, profile, row)
      }
      db.prepare('INSERT INTO core_project_sources(profile,legacy_hash) VALUES (?,?)').run(
        profile,
        source.digest
      )
    })
    return true
  }
  function load(root: string) {
    if (!ready()) return
    return withSettingsDatabase(dbFile, false, (db: SqlStore) => {
      const row = db
        .prepare(`SELECT p.version,p.details,(
          SELECT json_group_array(json(note) ORDER BY position)
          FROM core_project_memory WHERE profile=p.profile AND root=p.root
        ) AS notes
        FROM core_project_index p WHERE p.profile=? AND p.root=?`)
        .get(profile, root)
      if (row)
        return {
          ...JSON.parse(String(row.details)),
          root,
          version: row.version,
          notes: JSON.parse(String(row.notes)),
        }
    })
  }
  function save(project: { root: string; version: number }) {
    withSettingsDatabase(dbFile, true, (db: SqlStore) => {
      install(db)
      const current = db
        .prepare('SELECT version FROM core_project_index WHERE profile=? AND root=?')
        .get(profile, project.root)
      if ((current?.version ?? 0) !== project.version - 1)
        throw httpError(409, '项目记录已变化，请刷新后重试')
      db.prepare('INSERT OR IGNORE INTO core_project_sources(profile) VALUES (?)').run(profile)
      replace(db, profile, project)
    })
  }
  return { ready, load, save }
}
