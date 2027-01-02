import { ProtocolClient, type Transport } from '../../../packages/protocol/index.mts'
import type { DesktopBridgeAPI } from '../types/relay'

export const terminalKey = 'neko:last-terminal'
export const historyKey = (id: string) => `neko:history:${id}` as const

// Boot from the current workspace before mounting. Old browser values are
// imported once, never sent as a generic dump of the origin's storage.
const keys = [
  'neko:last-channel',
  'neko:last-task',
  terminalKey,
  'neko:lastProject',
  'neko:split',
  'neko:archived',
  'neko.scene.character',
  'neko:drawer-width',
  'neko:pane-percent',
  'neko:appearance',
] as const
export type UIKey = (typeof keys)[number] | `neko:history:${string}`
export const historyMarker = 'history_migrated_v63'

export function createPreferences(storage: () => Storage) {
  const memory = new Map<UIKey, string | null>()
  const queues = new Map<UIKey, Promise<void>>()
  let historyMigrated = false
  let request: ProtocolClient | undefined
  function legacy(key: UIKey) {
    try {
      return storage().getItem(key)
    } catch {
      return null
    }
  }
  function forget(key: UIKey, expected: string | null) {
    try {
      if (expected !== null && storage().getItem(key) === expected) storage().removeItem(key)
    } catch {}
  }
  function save(key: UIKey, value: string | null, ifMissing = false) {
    const api = request
    if (!api) return
    const previous = legacy(key)
    const run = async () => {
      try {
        const { saved } = await api.call('savePreferences', {
          body: { key, value, ifMissing },
          keepalive: true,
          timeout: 4000,
        })
        if (saved) forget(key, previous)
        // A racing import in another window has priority over this browser.
        else if (ifMissing && memory.get(key) === value) {
          const data = await api.call('preferences')
          const current = data.values[key]
          if (typeof current === 'string' && memory.get(key) === value) {
            memory.set(key, current)
            forget(key, previous)
          }
        }
      } catch {
        // Keep the exact legacy value until a confirmed import. An offline
        // user's later edits can still be read on the next local launch.
        if (!ifMissing && memory.get(key) === value) {
          try {
            if (value === null) storage().removeItem(key)
            else storage().setItem(key, value)
          } catch {}
        }
      }
    }
    const active = queues.get(key)
    const task = active ? active.then(run) : run()
    queues.set(key, task)
    void task.finally(() => {
      if (queues.get(key) === task) queues.delete(key)
    })
  }
  function getItem(key: UIKey) {
    if (memory.has(key)) return memory.get(key) ?? null
    const value = legacy(key)
    memory.set(key, value)
    if (value !== null) save(key, value, true)
    return value
  }
  function setItem(key: UIKey, value: string | null) {
    if (memory.has(key) && memory.get(key) === value) return
    memory.set(key, value)
    if (request) save(key, value)
    else
      try {
        if (value === null) storage().removeItem(key)
        else storage().setItem(key, value)
      } catch {}
  }
  return {
    async preload(send: Transport, readBookmark?: DesktopBridgeAPI['terminalPosition']) {
      // Read IPC and SQLite in parallel. A fast IPC reply must not be
      // overwritten by the workspace snapshot or legacy storage import.
      const bookmark =
        readBookmark &&
        Promise.resolve()
          .then(() => readBookmark())
          .catch(() => undefined)
      const api = new ProtocolClient(send)
      try {
        const { values } = await api.call('preferences', { timeout: 1600 })
        // Never import this marker from browser storage.
        historyMigrated = values[historyMarker] === '1'
        for (const [name, value] of Object.entries(values)) {
          if (
            typeof value !== 'string' ||
            (!keys.some((key) => key === name) && !/^neko:history:[\w-]+$/.test(name))
          )
            continue
          const key = name as UIKey
          memory.set(key, value)
          forget(key, legacy(key))
        }
        request = api
        for (const key of keys) getItem(key)
        // History shares a prefix with old group settings. Only read it for a
        // known task, never for every origin key beginning with neko:history:.
      } catch {
        /* A standalone preview can use its own local settings. */
      }
      const saved = await bookmark
      // Undefined means the desktop is unavailable. Null explicitly clears the position.
      if (saved === undefined) return
      setItem(terminalKey, saved?.task ?? null)
      if (saved) setItem(historyKey(saved.task), saved.call || null)
    },
    historyMigrated: () => historyMigrated,
    getItem,
    setItem,
    removeItem: (key: UIKey) => setItem(key, null),
    flush: () => Promise.all([...queues.values()]),
  }
}
export const uiPreferences = createPreferences(() => localStorage)

// The previous split setting described the left column, the workbench is on the right.
export function readPaneWidth(prefs: Pick<typeof uiPreferences, 'getItem'> = uiPreferences) {
  const current = Number(prefs.getItem('neko:pane-percent'))
  if (Number.isFinite(current) && current > 0 && current < 100) return Math.max(35, Math.min(65, current))
  const left = Number(prefs.getItem('neko:split'))
  return Number.isFinite(left) && left > 0 && left < 100 ? Math.max(35, Math.min(65, 100 - left)) : 50
}
