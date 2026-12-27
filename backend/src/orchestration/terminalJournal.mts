import type { JobRecord, RecordedCall, SqlStore, TerminalEntry } from '../contracts.mjs'
// Durable journal for already filtered member output. Never accept raw provider
// transcripts, tool arguments or interactive PTY data here.
import { appendTerminal } from './nativeConsole.mts'

const channels = new Set(['stream', 'message', 'command', 'stdout', 'exit', 'tool', 'limit'])
export const pageSize = 64
export function installTerminalJournal(db: SqlStore, { perTask = 16384, total = 131072 } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS core_terminal(
      id INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE,
      invocation_id TEXT NOT NULL, agent_id TEXT NOT NULL, node_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL,
      channel TEXT NOT NULL, text TEXT NOT NULL, UNIQUE(task_id,invocation_id,seq)
    );
    CREATE INDEX IF NOT EXISTS core_terminal_task ON core_terminal(task_id,id);
  `)
  const insert =
    db.prepare(`INSERT INTO core_terminal(task_id,invocation_id,agent_id,node_id,workspace_id,seq,at,channel,text)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,invocation_id,seq) DO NOTHING`)
  const prune = db.prepare(`DELETE FROM core_terminal WHERE task_id=? AND id<=(
    SELECT id FROM core_terminal WHERE task_id=? ORDER BY id DESC LIMIT 1 OFFSET ?)`)
  const trim = db.prepare('DELETE FROM core_terminal WHERE id<=?')
  const select = db.prepare(`SELECT seq,at,channel,text FROM core_terminal
    WHERE task_id=? AND invocation_id=? AND agent_id=? AND node_id=? AND workspace_id=? AND seq<?
    ORDER BY seq DESC LIMIT ?`)
  function rows(
    taskId: string,
    c: { id: string; agentId: string; nodeId: string; native?: { id?: string } },
    before = Number.MAX_SAFE_INTEGER
  ) {
    return select
      .all(taskId, c.id, c.agentId, c.nodeId, c.native?.id ?? '', before, pageSize + 1)
      .map((r) => ({ ...r })) as TerminalEntry[]
  }
  return {
    write({
      taskId,
      invocationId,
      agentId,
      nodeId,
      workspaceId,
      row,
    }: {
      taskId: string
      invocationId: string
      agentId: string
      nodeId: string
      workspaceId: string
      row: { seq: number; channel: string; text: string; at: string }
    }) {
      if (
        !Number.isSafeInteger(row.seq) ||
        row.seq < 1 ||
        !channels.has(row.channel) ||
        typeof row.text !== 'string' ||
        !row.text ||
        row.text.length > 280 ||
        typeof row.at !== 'string' ||
        !Number.isFinite(Date.parse(row.at))
      )
        throw Error('Invalid terminal record')
      const r = insert.run(
        taskId,
        invocationId,
        agentId,
        nodeId,
        workspaceId,
        row.seq,
        row.at,
        row.channel,
        row.text
      )
      if (!r.changes) return false
      // Primary keys are monotone: deletions always remove a prefix, never the newest row.
      if (r.lastInsertRowid > perTask) prune.run(taskId, taskId, perTask)
      if (r.lastInsertRowid > total)
        trim.run(
          typeof r.lastInsertRowid === 'bigint'
            ? r.lastInsertRowid - BigInt(total)
            : r.lastInsertRowid - total
        )
      return true
    },
    restore(task: JobRecord) {
      for (const c of task.orchestration.invocations) {
        if (!c.native?.id) continue
        const saved = rows(task.id, c)
        if (!saved.length) continue
        const tail: TerminalEntry[] = []
        for (const r of merge(saved, c.terminal)) appendTerminal(tail, r)
        c.terminal = tail
      }
    },
    page(
      taskId: string,
      c: Pick<RecordedCall, 'id' | 'agentId' | 'nodeId' | 'terminal'> & { native?: { id?: string } },
      before?: number
    ) {
      const saved = rows(taskId, c, before)
      return historyPage(c, before, saved)
    },
  }
}
function merge(saved: TerminalEntry[], fallback: TerminalEntry[] = []) {
  const entries = new Map(fallback.map((r) => [r.seq, r]))
  for (const row of saved) entries.set(row.seq, row)
  return [...entries.values()].sort((a, b) => a.seq - b.seq)
}

export function historyPage(
  c: { terminal?: TerminalEntry[]; id: string },
  before = Number.MAX_SAFE_INTEGER,
  saved: TerminalEntry[] = []
) {
  const all = merge(
    saved,
    (c.terminal ?? []).filter((r: { seq: number }) => r.seq < before)
  )
  const rows = all.slice(-pageSize)
  const older = all.length > rows.length
  const missing =
    rows.some((r, i) => i > 0 && rows[i - 1].seq + 1 !== r.seq) ||
    (!older && rows.length > 0 && rows[0].seq > 1) ||
    (before !== Number.MAX_SAFE_INTEGER && rows.at(-1)?.seq !== before - 1)
  return { invocationId: c.id, rows, older, missing, archived: saved.length > 0 }
}
