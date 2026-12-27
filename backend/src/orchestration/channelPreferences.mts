import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { SqlStore } from '../contracts.mjs'
import { validateWorkspaceFile } from '../handoffBuilder.mts'

export function installPreferences(db: SqlStore) {
  const firstInstall = !db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_preferences'")
    .get()
  db.exec(`CREATE TABLE IF NOT EXISTS channel_preferences(
  channel_id TEXT PRIMARY KEY REFERENCES core_channels(id) ON DELETE CASCADE,
  body TEXT NOT NULL DEFAULT '{}',root TEXT);
 CREATE TABLE IF NOT EXISTS channel_drafts(
  channel_id TEXT NOT NULL REFERENCES core_channels(id) ON DELETE CASCADE,
  thread TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(channel_id,thread));`)
  if (firstInstall)
    db.exec(
      `INSERT INTO channel_preferences(channel_id,body) SELECT id,'{"prior":true}' FROM core_channels WHERE kind='group'`
    )
}
function check(ok: unknown): asserts ok {
  if (!ok) throw Object.assign(Error('无效的群设置或草稿，请刷新后重试。'), { status: 400 })
}
type Grant = {
  limit: number
  revision: number
  members: { id: string; key: string }[]
  first: unknown
  reviewer: unknown
}
function validGrant(value: unknown, channel: { revision: number; members: { id: string; key: string }[] }) {
  const grant = value as Grant | undefined
  return (
    grant &&
    Number.isInteger(grant.limit) &&
    grant.limit >= 2 &&
    grant.limit <= 12 &&
    grant.revision === channel.revision &&
    Array.isArray(grant.members) &&
    grant.members.length >= 2 &&
    grant.members.length <= 32 &&
    grant.members.some((item) => item.id === grant.first) &&
    new Set(grant.members.map((item) => item?.id)).size === grant.members.length &&
    grant.members.every((item) =>
      channel.members.some((member) => member.id === item?.id && member.key === item?.key)
    ) &&
    (!grant.reviewer ||
      grant.members.some((item) => item.id === grant.reviewer && item.id !== grant.first)) &&
    JSON.stringify(grant).length <= 32000
  )
}
function draft(db: SqlStore, id: string, body: { thread?: string; value?: unknown }) {
  const { thread } = body
  const value = body.value as Record<string, unknown> | null | undefined
  check(
    typeof thread === 'string' &&
      thread.length <= 180 &&
      (!thread || db.prepare('SELECT 1 FROM core_room WHERE channel_id=? AND id=?').get(id, thread))
  )
  const read = () =>
    db.prepare('SELECT body FROM channel_drafts WHERE channel_id=? AND thread=?').get(id, thread)?.body
  if (value === undefined) return { draft: JSON.parse(String(read() ?? 'null')) }
  if (value === null) db.prepare('DELETE FROM channel_drafts WHERE channel_id=? AND thread=?').run(id, thread)
  else {
    check(
      typeof value.text === 'string' && value.text.length <= 32000 && JSON.stringify(value).length <= 136000
    )
    const { text, target, key, quote, handoff, resolveRound, revision, route } = value
    check(route === undefined || route === 'auto' || route === 'memo')
    check(
      [target, key, quote, resolveRound].every((field) => field === undefined || typeof field === 'string')
    )
    db.prepare(
      'INSERT INTO channel_drafts VALUES(?,?,?) ON CONFLICT(channel_id,thread) DO UPDATE SET body=excluded.body'
    ).run(id, thread, JSON.stringify({ text, target, key, quote, handoff, resolveRound, revision, route }))
  }
  return { saved: true }
}
export function boundRoot(db: SqlStore, id: string) {
  const value = db.prepare('SELECT root FROM channel_preferences WHERE channel_id=?').get(id)?.root
  return typeof value === 'string' ? value : undefined
}
export async function preferenceChange(
  db: SqlStore,
  channel: import('./channels.mts').Channel,
  body: import('../../../packages/protocol/index.mts').ChangePreferencesRequest,
  options: { protectedPaths?: string[] }
) {
  const { id } = channel
  check(body && typeof body === 'object')
  if (body.action === 'draft') return draft(db, id, body)
  let root: string | null | undefined
  if (body.action === 'project') {
    check(channel.kind === 'group' || channel.kind === 'direct')
    root = body.path
    if (root !== null) {
      check(typeof root === 'string' && path.isAbsolute(root) && path.resolve(root) !== path.parse(root).root)
      await validateWorkspaceFile(root, 'neko-tree-probe', options)
      root = path.resolve(root)
    }
  }
  const saved = db.prepare('SELECT body,root FROM channel_preferences WHERE channel_id=?').get(id)
  const prefs = JSON.parse(String(saved?.body ?? '{}'))
  switch (body.action) {
    case 'project':
      prefs.project = root ? { label: path.basename(root), id: randomUUID() } : null
      break
    case 'pin':
      check(typeof body.value === 'boolean')
      prefs.pin = body.value ? Date.now() : 0
      break
    case 'history':
      check(typeof body.value === 'boolean')
      prefs.history = body.value
      break
    case 'preset':
      check(validGrant(body.value, channel))
      prefs.preset = body.value
      break
    case 'relay':
      check(channel.kind === 'group' && (body.value === null || validGrant(body.value, channel)))
      prefs.relay = body.value
      if (body.value) prefs.preset = body.value
      break
    case 'migrate':
      if (prefs.history === undefined && typeof body.history === 'boolean') prefs.history = body.history
      if (
        prefs.pin === undefined &&
        typeof body.pin === 'number' &&
        Number.isSafeInteger(body.pin) &&
        body.pin > 0
      )
        prefs.pin = body.pin
      if (prefs.relay === undefined && body.relay && validGrant(body.relay, channel)) prefs.relay = body.relay
      break
    case 'visibility': {
      check(
        typeof body.value === 'boolean' &&
          typeof body.key === 'string' &&
          db.prepare("SELECT 1 FROM core_room WHERE channel_id=? AND id=? AND kind='reply'").get(id, body.key)
      )
      db.prepare('UPDATE core_room SET hidden=? WHERE channel_id=? AND id=?').run(
        Number(body.value),
        id,
        body.key
      )
      return { key: body.key }
    }
    default:
      check(false)
  }
  db.prepare(
    'INSERT INTO channel_preferences VALUES(?,?,?) ON CONFLICT(channel_id) DO UPDATE SET body=excluded.body,root=excluded.root'
  ).run(id, JSON.stringify(prefs), root === undefined ? (saved?.root ?? null) : root)
  return {}
}
