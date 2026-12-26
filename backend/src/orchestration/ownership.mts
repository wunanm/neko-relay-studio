import { randomUUID } from 'node:crypto'
import { lstatSync, unlinkSync } from 'node:fs'
import { errorInfo } from '../errorInfo.mjs'
import { required } from '../required.mjs'
import { alive } from './inbox.mjs'

// A kernel-held SQLite lock survives a stalled event loop and is released
// even on abrupt process death. No heartbeat expiry can evict a live owner.
export function ownership(file: string, Database: typeof import('node:sqlite').DatabaseSync) {
  const id = randomUUID()
  const location = (token: string) => `${file}.owner-${token}`
  let held: import('node:sqlite').DatabaseSync | undefined
  return {
    acquire() {
      if (!held) {
        const connection = new Database(location(id))
        try {
          connection.exec('BEGIN EXCLUSIVE')
          held = connection
        } catch (error) {
          connection.close()
          throw error
        }
      }
      return id
    },
    active(pid: number, token?: string) {
      if (!pid) return false
      if (!token) return alive(pid) // Older records have no independent lease.
      if (!/^[a-f0-9-]{36}$/.test(token)) return true
      if (held && token === id) return true
      let probe: import('node:sqlite').DatabaseSync | undefined
      try {
        const candidate = location(token)
        if (!lstatSync(candidate).isFile()) return true
        probe = new Database(candidate, { readOnly: true })
        required(probe, 'probe').prepare('PRAGMA schema_version').get()
        return false
      } catch (error) {
        // Busy, permission failures and unreadable locks are never grounds
        // to seize a project. A missing lease was explicitly released.
        return errorInfo(error).code !== 'ENOENT'
      } finally {
        probe?.close()
      }
    },
    close() {
      if (!held) return
      held.close()
      held = undefined
      try {
        unlinkSync(location(id))
      } catch {
        /* an unlocked marker is harmless */
      }
    },
  }
}
