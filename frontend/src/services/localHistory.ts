import { historyMarker } from './uiPreferences'

// IndexedDB uses structured cloning. Never stringify entire conversations on a keystroke.
let opening: Promise<IDBDatabase> | undefined
function database() {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('neko-local-history', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('records')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => {
          db.close()
          opening = undefined
        }
        resolve(db)
      }
    })
    opening.catch(() => {
      opening = undefined
    })
  }
  return opening
}

async function saveLegacy(key: string, value: unknown) {
  const db = await database()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('records', 'readwrite')
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
    tx.objectStore('records').put(value, key)
  })
  // A legacy copy is removed only after the replacement is durable.
  try {
    localStorage.removeItem(key)
  } catch {
    /* storage blocked */
  }
}

async function readLegacy<T>(key: string, migrating = false): Promise<T | undefined> {
  const db = await database()
  // A migration is a read-if-absent and an insert in one transaction.
  // If the user made a newer selection, the IndexedDB copy always wins.
  let legacy: string | null = null
  try {
    legacy = localStorage.getItem(key)
  } catch (error) {
    if (migrating) throw error
  }
  const value = await new Promise<T | undefined>((resolve, reject) => {
    const tx = db.transaction('records', legacy === null ? 'readonly' : 'readwrite')
    const store = tx.objectStore('records')
    const req = store.get(key)
    let result: T | undefined
    req.onsuccess = () => {
      result = req.result
      if (result !== undefined || legacy === null) return
      try {
        result = JSON.parse(legacy) as T
        store.add(result, key)
      } catch (error) {
        tx.abort()
        reject(error)
      }
    }
    tx.oncomplete = () => resolve(result)
    tx.onabort = () => reject(tx.error)
  })
  if (legacy !== null) {
    try {
      if (localStorage.getItem(key) === legacy) localStorage.removeItem(key)
    } catch {
      /* keep legacy copy */
    }
  }
  return value
}

type Request = <T>(path: string, init?: RequestInit, timeout?: number) => Promise<T>
let backend: Request | undefined
const endpoint = '/api/orchestration/ui-record'
const queue = new Map<string, Promise<void>>()
function serial<T>(key: string, action: () => Promise<T>) {
  const next = (queue.get(key) ?? Promise.resolve()).then(action)
  const settled = next.then(
    () => {},
    () => {}
  )
  queue.set(key, settled)
  void settled.then(() => {
    if (queue.get(key) === settled) queue.delete(key)
  })
  return next
}
const supported = (key: string) => key.length <= 512 && /^(?:discussion:|neko:card:).+$/u.test(key)
function api<T>(request: Request, body: object) {
  return request<T>(endpoint, { method: 'POST', body: JSON.stringify(body) })
}

async function clearImported(key: string, source: unknown) {
  const db = await database()
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('records', 'readwrite')
    transaction.onabort = () => reject(transaction.error)
    transaction.oncomplete = () => resolve()
    const store = transaction.objectStore('records')
    const item = store.get(key)
    item.onsuccess = () => {
      try {
        if (JSON.stringify(item.result) === JSON.stringify(source)) store.delete(key)
      } catch {
        /* A different or non-serializable legacy value stays local. */
      }
    }
  })
}
async function readThrough<T>(key: string, request: Request, migrating = false): Promise<T | undefined> {
  const read = () => api<{ value: T | null }>(request, { key }).then((row) => row.value ?? undefined)
  const stored = migrating ? await read() : await read().catch(() => undefined)
  if (stored !== undefined) return stored
  const previous = await readLegacy<T>(key, migrating)
  if (previous === undefined) return undefined
  try {
    const { saved } = await api<{ saved: boolean }>(request, { key, value: previous, ifMissing: true })
    if (saved) {
      await clearImported(key, previous)
      return previous
    }
    return await read()
  } catch (error) {
    if (migrating) throw error
    return previous
  }
}

export function saveRecord(key: string, value: unknown) {
  return serial(key, async () => {
    if (!backend || !supported(key)) return saveLegacy(key, value)
    const result = await api<{ saved: boolean }>(backend, { key, value })
    if (!result.saved) throw Error('保存本机记录失败')
  })
}
export function loadRecord<T>(key: string) {
  return serial(key, () => (backend && supported(key) ? readThrough<T>(key, backend) : readLegacy<T>(key)))
}

export function connectHistory(request: Request) {
  backend = request
}

// Only migrate records owned by the desktop app. The paired phone's
// non-exportable device identity lives in a separate browser database.
async function migrateHistory(request: Request) {
  const keys = new Set<string>()
  let complete = true
  try {
    for (const key of Object.keys(localStorage)) if (supported(key)) keys.add(key)
  } catch {
    complete = false
  }
  try {
    if (
      !indexedDB.databases ||
      (await indexedDB.databases()).some((item) => item.name === 'neko-local-history')
    ) {
      const db = await database()
      const ids = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const result = db.transaction('records').objectStore('records').getAllKeys()
        result.onsuccess = () => resolve(result.result)
        result.onerror = () => reject(result.error)
      })
      for (const id of ids) if (typeof id === 'string' && supported(id)) keys.add(id)
    }
  } catch {
    complete = false
  }
  for (const key of keys) {
    try {
      await serial(key, () => readThrough(key, request, true))
    } catch {
      complete = false
    }
  }
  if (complete)
    await request('/api/orchestration/preferences', {
      method: 'POST',
      body: JSON.stringify({ key: historyMarker, value: '1' }),
    })
}

// Start only after React has mounted. Keep synchronous connection setup
// separate so the first on-demand read or edit already goes through SQLite.
export function scheduleHistoryMigration(migrated: boolean) {
  const request = backend
  if (!request || migrated) return
  const timer = setTimeout(() => {
    void migrateHistory(request).catch(() => {
      /* A failed marker write is safe to retry on the next launch. */
    })
  }, 3000)
  return () => clearTimeout(timer)
}
