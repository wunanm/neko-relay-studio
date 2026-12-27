import { channels, type Channel } from './api'
function parse(key: string) {
  const raw = localStorage.getItem(key)
  if (raw)
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
}
// Delete each old value only after its corresponding SQLite write succeeds.
export async function migratePreferences(rows: Channel[]) {
  const pins = 'neko:pinned-groups'
  const ids = parse(pins)
  const keys = Object.keys(localStorage)
  for (const row of rows) {
    const relay = `neko:relay-default:${row.id}`
    const history = `neko:history:${row.id}`
    const old = localStorage.getItem(history)
    const rank = Array.isArray(ids) ? ids.indexOf(row.id) : -1
    if (old !== null || rank >= 0 || localStorage.getItem(relay)) {
      const result = await channels.preferences(row.id, {
        action: 'migrate',
        pin: rank < 0 ? 0 : ids.length - rank,
        history: old === null ? undefined : old === 'recent',
        relay: parse(relay),
      })
      row.preferences = result.channel.preferences
      localStorage.removeItem(history)
      localStorage.removeItem(relay)
    }
    await migrateExtras(row, keys)
  }
  if (ids) localStorage.removeItem(pins)
}

async function migrateExtras(row: Channel, keys: string[]) {
  for (const key of keys) {
    if (key.startsWith(`neko:relay-preset:[${JSON.stringify(row.id)},`)) {
      const value = parse(key)
      if (value?.revision === row.revision && !row.preferences?.preset) {
        const result = await channels.preferences(row.id, { action: 'preset', value })
        row.preferences = result.channel.preferences
      }
      localStorage.removeItem(key)
    }
    const prefix = 'neko:channel-draft:'
    if (!key.startsWith(`${prefix}[${JSON.stringify(row.id)},`)) continue
    const [, thread] = JSON.parse(key.slice(prefix.length))
    const value = parse(key)
    if (value?.text) {
      const current = await channels.draft(row.id, thread)
      if (current.draft?.text && current.draft.text !== value.text) continue
      if (!current.draft) await channels.saveDraft(row.id, thread, value)
    }
    localStorage.removeItem(key)
  }
}
