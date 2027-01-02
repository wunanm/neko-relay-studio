import type { SqlStore } from '../contracts.mjs'
import { storedText } from '../required.mts'

const allowed = new Set([
  'neko:last-channel',
  'neko:last-task',
  'neko:lastProject',
  'neko:split',
  'neko:archived',
  'neko.scene.character',
  'neko:drawer-width',
  'neko:pane-percent',
  'neko:appearance',
  'neko:last-terminal',
  'history_migrated_v63',
])
export function preferenceKey(key: unknown): key is string {
  return typeof key === 'string' && (allowed.has(key) || /^neko:history:(core-)?[\da-f-]{36}$/i.test(key))
}
export function uiPreferences(db: SqlStore, input: unknown) {
  if (!input)
    return {
      values: Object.fromEntries(
        db
          .prepare(
            "SELECT name,value FROM desktop_preferences WHERE name NOT LIKE 'discussion:%' AND name NOT LIKE 'neko:card:%'"
          )
          .all()
          .filter((row) => preferenceKey(row.name))
          .map(({ name, value }) => [name, value])
      ),
    }
  const { key, value, ifMissing } = input as Record<string, unknown>
  if (
    !preferenceKey(key) ||
    (key === 'history_migrated_v63' && value !== '1') ||
    (value !== null && (typeof value !== 'string' || Buffer.byteLength(value) > 65536)) ||
    (ifMissing !== undefined && typeof ifMissing !== 'boolean')
  )
    throw Object.assign(Error('无效的桌面偏好设置'), { status: 400 })
  if (value === null) {
    if (ifMissing) return { saved: false }
    db.prepare('DELETE FROM desktop_preferences WHERE name=?').run(key)
    return { saved: true }
  }
  const sql =
    'INSERT INTO desktop_preferences(name,value) VALUES(?,?) ON CONFLICT(name) ' +
    (ifMissing ? 'DO NOTHING' : 'DO UPDATE SET value=excluded.value')
  return { saved: db.prepare(sql).run(key, value).changes === 1 }
}
// Only presentation state. This store cannot change account bindings or task approvals.
export function uiRecord(db: SqlStore, body: unknown) {
  const { key, value, ifMissing } = (body ?? {}) as Record<string, unknown>
  function invalid(): never {
    throw Object.assign(Error('无效的本地记录'), { status: 400 })
  }
  if (
    typeof key !== 'string' ||
    key.length > 512 ||
    !/^(?:discussion:|neko:card:).+$/u.test(key) ||
    /[\p{Cc}]/u.test(key)
  )
    invalid()
  if (value === undefined) {
    const row = db.prepare('SELECT value FROM desktop_preferences WHERE name=?').get(key)
    return { value: row ? JSON.parse(storedText(row.value)) : null }
  }
  if (!value || typeof value !== 'object' || (ifMissing !== undefined && typeof ifMissing !== 'boolean'))
    invalid()
  const data = JSON.stringify(value)
  if (Buffer.byteLength(data) > 1024 * 1024) throw Object.assign(Error('本地记录超过 1 MiB'), { status: 413 })
  const sql =
    'INSERT INTO desktop_preferences(name,value) VALUES(?,?) ON CONFLICT(name) ' +
    (ifMissing ? 'DO NOTHING' : 'DO UPDATE SET value=excluded.value')
  return { saved: db.prepare(sql).run(key, data).changes === 1 }
}
