import { createHash } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SqlStore } from './contracts.mjs'
import { errorInfo } from './errorInfo.mts'
import { httpError } from './storage.mts'

// A portable task backup is an untrusted input. It must never be a source of
// executable paths, host permissions, prompt injection permissions or MCP pins.
const database = (dataFile: string) => path.join(path.dirname(dataFile), 'local-settings.sqlite')
const kinds = ['extensions', 'ecosystem', 'skills', 'mcp']
const backup = (file: string) => `${file}.pre-sqlite`
const changed = () => httpError(409, '本机设置已在其他位置更改。请核对配置并重新打开 Neko。')

export function settingsPaths(dataFile: string, projectFile: string) {
  return [
    ...['', '-journal', '-wal', '-shm'].map((suffix) => database(dataFile) + suffix),
    ...[projectFile, ...kinds.map((kind) => `${dataFile}.${kind}.json`)].flatMap((file) => [
      file,
      backup(file),
    ]),
  ]
}
export function profileKey(dataFile: string) {
  const profile = path.basename(dataFile)
  return process.platform === 'win32' ? profile.toLowerCase() : profile
}

function regular(file: string) {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!info) return false
  if (!info.isFile() || info.nlink !== 1) throw Error('本机设置不支持链接或特殊文件。')
  return true
}

export function readLegacy(file: string) {
  if (!regular(file)) return
  const bytes = readFileSync(file)
  return {
    value: JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')),
    digest: createHash('sha256').update(bytes).digest('hex'),
  }
}

// A crash after COMMIT but before rename can only retry the exact same import.
// Never keep an old grant file active, overwrite a backup or import it twice.
export function archiveLegacy(file: string, digest: string | null) {
  if (!regular(file)) return
  if (!digest || regular(backup(file)) || readLegacy(file)?.digest !== digest) throw changed()
  renameSync(file, backup(file))
}

// Short-lived connections keep no handles across a maintenance switch.
export function withSettingsDatabase<T>(file: string, write: true, action: (db: SqlStore) => T): T
export function withSettingsDatabase<T>(
  file: string,
  write: boolean,
  action: (db: SqlStore) => T
): T | undefined
export function withSettingsDatabase<T>(file: string, write: boolean, action: (db: SqlStore) => T) {
  if (!regular(file)) {
    if (!write) return
    mkdirSync(path.dirname(file), { recursive: true })
    try {
      closeSync(openSync(file, 'wx', 0o600))
    } catch (error) {
      if (errorInfo(error).code !== 'EEXIST' || !regular(file)) throw error
    }
  }
  const db = new DatabaseSync(file, { readOnly: !write })
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF;')
    if (write) db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    const result = action(db)
    if (write) db.exec('COMMIT')
    return result
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
}

export function hostSettings(dataFile: string, kind: string) {
  if (!kinds.includes(kind)) throw Error('未知的本机设置。')
  const file = `${dataFile}.${kind}.json`
  const profile = profileKey(dataFile)
  const dbFile = database(dataFile)
  let revision = 0
  const get = (db: SqlStore) =>
    db
      .prepare('SELECT revision, body, legacy_hash FROM local_settings WHERE profile=? AND kind=?')
      .get(profile, kind) as { revision: number; body: string; legacy_hash: string | null } | undefined
  function store(value: unknown, legacyHash: string | null = null) {
    const version = withSettingsDatabase(dbFile, true, (db: SqlStore) => {
      db.exec(`CREATE TABLE IF NOT EXISTS local_settings(
        profile TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL,
        body TEXT NOT NULL CHECK(json_valid(body)), legacy_hash TEXT,
        PRIMARY KEY(profile,kind)
      ) STRICT`)
      const current = get(db)
      if ((current?.revision ?? 0) !== revision) throw changed()
      db.prepare(`INSERT INTO local_settings(profile, kind, revision, body, legacy_hash)
      VALUES (?,?,?,?,?) ON CONFLICT(profile,kind) DO UPDATE
      SET revision=excluded.revision,body=excluded.body,legacy_hash=excluded.legacy_hash`).run(
        profile,
        kind,
        revision + 1,
        JSON.stringify(value),
        legacyHash
      )
      return revision + 1
    })
    revision = version
  }
  function read<Document, Result>(validate: (doc: Document) => Result): Result {
    const row = withSettingsDatabase(dbFile, false, get)
    if (row) {
      const result = validate(JSON.parse(row.body))
      archiveLegacy(file, row.legacy_hash)
      revision = row.revision
      return result
    }
    if (revision) throw changed()
    const old = readLegacy(file)
    if (!old) throw Object.assign(Error('无本机配置'), { code: 'ENOENT' })
    const result = validate(old.value)
    store(old.value, old.digest)
    archiveLegacy(file, old.digest)
    return result
  }
  function assertCurrent() {
    if (regular(file) || (withSettingsDatabase(dbFile, false, get)?.revision ?? 0) !== revision)
      throw changed()
    return true
  }
  return {
    file,
    read,
    assertCurrent,
    save(value: unknown) {
      if (regular(file)) throw changed()
      store(value)
    },
  }
}

// Reuse each manager's schema validator. A malformed legacy file disables
// that manager alone. No activation, tool connection or model call occurs.
type Manager = { file: string; manage: (input: { op: 'list' }) => unknown }
export async function importLegacySettings({
  projectBook,
  extensions,
  skills,
  mcp,
}: {
  projectBook: { file: string; migrate: () => unknown }
  extensions: { file: string; list: () => unknown }
  skills: Manager
  mcp: Manager
}) {
  for (const [name, manager, load] of [
    ['项目记忆', projectBook, () => projectBook.migrate()],
    ['扩展', extensions, () => extensions.list()],
    ['技能', skills, () => skills.manage({ op: 'list' })],
    ['MCP', mcp, () => mcp.manage({ op: 'list' })],
  ] as const) {
    try {
      if (regular(manager.file)) await load()
    } catch {
      console.warn(`${name}设置未迁移，原配置已保留。请核对本机配置。`)
    }
  }
}
