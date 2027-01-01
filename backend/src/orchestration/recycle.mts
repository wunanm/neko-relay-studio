import { randomUUID } from 'node:crypto'
import type { SqlStore } from '../contracts.mjs'
import { required } from '../required.mts'

// A local recycle bin is a reversible change to the library, not a filesystem
// operation. Keep execution evidence, learning rows and billing references intact.
export function installRecycle(db: SqlStore) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS core_recycle(kind TEXT NOT NULL,id TEXT NOT NULL,batch TEXT NOT NULL,label TEXT NOT NULL,at TEXT NOT NULL,PRIMARY KEY(kind,id))'
  )
}

function reject(message: string): never {
  throw Object.assign(new Error(message), { status: 409, code: 'RECYCLE_CONFLICT' })
}
const idle = new Set([
  'completed',
  'rejected',
  'failed',
  'cancelled',
  'blocked',
  'needs_revision',
  'awaiting_approval',
  'awaiting_merge_approval',
  'APPROVED',
  'FAILED',
  'REJECTED',
  'IN_REVIEW',
  'WAITING_HANDOFF_APPROVAL',
  'SELECT_LANE',
])

type RecycledTask = { workspacePath?: string; status?: string; stage?: string; room?: string; title?: string }
export function recycle(
  db: SqlStore,
  body: { action?: string; ids?: string[]; batch?: string; path?: string } | null | undefined,
  legacy: ((id: string) => unknown) | undefined,
  busy: (id: string) => boolean
) {
  const list = () => db.prepare('SELECT kind,id,batch,label,at FROM core_recycle ORDER BY at DESC').all()
  if (body === undefined) return list()
  db.exec('BEGIN IMMEDIATE')
  try {
    const { action, ids: selection, batch } = body ?? {}
    function handleRestore() {
      if (
        typeof batch !== 'string' ||
        !db.prepare('DELETE FROM core_recycle WHERE batch=?').run(batch).changes
      )
        reject('这条记录已恢复，请刷新。')
    }
    if (action === 'restore') {
      handleRestore()
    } else {
      if (
        !action ||
        !['task', 'project', 'channel', 'conversation'].includes(action) ||
        !Array.isArray(selection) ||
        !selection.length ||
        selection.some((id) => typeof id !== 'string' || !id || id.length > 200) ||
        new Set(selection).size !== selection.length ||
        (action !== 'project' && selection.length !== 1)
      )
        reject('无效的移除范围。')
      const ids = selection
      const old = list()
      const add = db.prepare('INSERT INTO core_recycle VALUES(?,?,?,?,?)')
      const at = new Date().toISOString(),
        key = randomUUID()
      function handleChannel() {
        const id = ids[0],
          item = db.prepare('SELECT title FROM core_channels WHERE id=?').get(id)
        if (!item || busy(id) || old.some((r) => r.kind === 'channel' && r.id === id))
          reject('会话已移除或正在回复，请刷新或等回复结束。')
        const linked = db
          .prepare(
            "SELECT json_extract(body,'$.orchestration.status') status FROM channel_tasks LEFT JOIN core_tasks ON task_id=core_tasks.id WHERE channel_id=?"
          )
          .all(id)
        if (action === 'channel' && linked.length) reject('会话仍有关联任务。')
        if (linked.some((row) => !idle.has(String(row.status))))
          reject('会话中仍有任务在工作，请先停止执行。')
        add.run('channel', id, key, required(item, 'item').title, at)
      }
      if (action === 'channel' || action === 'conversation') {
        handleChannel()
      } else {
        const find = db.prepare(
          "SELECT json_extract(body,'$.title') title,json_extract(body,'$.orchestration.status') status,json_extract(body,'$.workspacePath') workspacePath,channel_id room FROM core_tasks LEFT JOIN channel_tasks ON task_id=core_tasks.id WHERE core_tasks.id=?"
        )
        const rows = ids.map((id: string) => (find.get(id) ?? legacy?.(id)) as RecycledTask | undefined)
        const path = rows[0]?.workspacePath
        if (
          action === 'project' &&
          (!path || path !== body?.path || rows.some((t) => t?.workspacePath !== path))
        )
          reject('项目范围已变化，请重新选择。')
        for (const [i, t] of rows.entries()) {
          if (
            !t ||
            !idle.has(t.status ?? t.stage ?? '') ||
            busy(t.room ?? ids[i]) ||
            old.some((r) => r.kind === 'task' && r.id === ids[i])
          )
            reject('所选任务已移除或仍在工作。请先停止执行和会话回复，再移入回收站。')
          add.run('task', ids[i], key, action === 'project' ? required(path, 'path') : t.title || ids[i], at)
        }
      }
    }
    const result = list()
    db.exec('COMMIT')
    return result
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
