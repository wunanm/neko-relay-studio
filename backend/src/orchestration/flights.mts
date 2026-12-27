// One authorization can launch one executor. Reopening is read-only with
// respect to providers: it may attach to the original flight, never start one.
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { JobRecord, RecordedCall, SqlStore } from '../contracts.mjs'
import { alive, digest, installInbox, recoverLocal, spawnTurn } from './inbox.mts'

export { digest }
export function binding(task: JobRecord, c: RecordedCall) {
  return digest(
    JSON.stringify([
      task.id,
      c.id,
      c.attemptId,
      task.orchestration.planHash,
      c.planVersion,
      c.nodeId,
      c.agentId,
      c.modelId,
      c.connection.connectionId,
      c.connection.configVersion,
      c.effectivePermissions.permissionsHash,
      c.startedAt,
    ])
  )
}
export function installFlights(db: SqlStore, file: string, owner?: import('./roomTypes.mjs').RoomOwner) {
  db.exec(`CREATE TABLE IF NOT EXISTS core_flights(
    id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES core_tasks(id) ON DELETE CASCADE,
    binding TEXT NOT NULL, ticket TEXT, owner INTEGER NOT NULL, executor INTEGER,
    deadline INTEGER NOT NULL, pulse INTEGER NOT NULL, stop INTEGER NOT NULL DEFAULT 0,
    rev INTEGER NOT NULL DEFAULT 0, packet TEXT, checksum TEXT,
    sent INTEGER, received INTEGER, consumed INTEGER, attaches INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS core_flights_task ON core_flights(task,consumed);`)
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('core_flights') WHERE name='lease'").get())
      db.exec('ALTER TABLE core_flights ADD COLUMN lease TEXT')
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  installInbox(db)
  const header = db.prepare(
    'SELECT binding,owner,lease,executor,deadline,pulse,rev,received,stop FROM core_flights WHERE id=? AND task=? AND consumed IS NULL'
  )
  const handle = (task: JobRecord, c: { id: string }) =>
    header.get(c.id, task.id) as
      | {
          binding: string
          owner: number
          lease: string
          executor: number
          deadline: number
          pulse: number
          rev: number
          received: number | null
          stop: number
        }
      | undefined
  // The executor can abort before the CLI receiver has closed its child.
  // Read the sealed reply without consuming it or reopening any tool work.
  const stopping = db.prepare(
    'SELECT f.sent,i.receiver,i.sealed,i.reply,i.checksum FROM core_flights f ' +
      'JOIN core_tasks t ON t.id=f.task LEFT JOIN core_inbox i ON i.id=f.id ' +
      'WHERE f.id=? AND f.task=? AND f.owner=? AND f.binding=? AND f.stop=1 AND f.consumed IS NULL ' +
      "AND json_extract(t.body,'$.orchestration.status')='cancelling'"
  )
  const owned = new Set<string>()
  function launch(
    task: JobRecord,
    c: RecordedCall,
    input: { input: object; context: object; home: string; effort?: string }
  ) {
    const ticket = randomUUID(),
      deadline = Date.parse(c.startedAt ?? '') + c.effectivePermissions.maxRuntimeMs
    db.prepare(
      'INSERT INTO core_flights(id,task,binding,ticket,owner,deadline,pulse,lease) VALUES(?,?,?,?,?,?,?,?)'
    ).run(
      c.id,
      task.id,
      binding(task, c),
      digest(ticket),
      process.pid,
      deadline,
      Date.now(),
      owner?.acquire() ?? null
    )
    owned.add(c.id)
    spawnTurn({ ...input, file, id: c.id, taskId: task.id, ticket }, c.agentId)
  }
  function take(task: JobRecord) {
    const rows = task.orchestration.invocations.flatMap((call) => {
      if (call.status !== 'running') return []
      const row = handle(task, call)
      return row ? [{ row, call }] : []
    })
    if (!rows.length) return []
    if (rows.some(({ row }) => (owner ? owner.active(row.owner, row.lease) : alive(row.owner)))) return null
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const { row, call } of rows) {
        if (
          !db
            .prepare(
              'UPDATE core_flights SET owner=?,lease=?,attaches=attaches+1 WHERE id=? AND owner=? AND lease IS ? AND consumed IS NULL'
            )
            .run(process.pid, owner?.acquire() ?? null, call.id, row.owner, row.lease).changes
        ) {
          db.exec('ROLLBACK')
          return null
        }
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    for (const { call } of rows) owned.add(call.id)
    return rows.map((x) => x.call)
  }
  async function observe(
    task: JobRecord,
    c: RecordedCall,
    signal: AbortSignal,
    closed: () => unknown,
    apply: (
      progress: import('../contracts.mjs').FlightProgress,
      rows: import('../contracts.mjs').TerminalEntry[],
      revision: number
    ) => void
  ) {
    let rev = 0,
      last = c.terminal?.at(-1)?.seq ?? 0
    let waitingSince: number
    const stamp = binding(task, c)
    const unknown = { status: 'unknown' }
    function recoverFlight(now: number) {
      // The last commit can race a process exit. Check it before declaring loss.
      const latest = handle(task, c)
      if (latest?.received) return true
      if (
        !latest ||
        latest.owner !== process.pid ||
        latest.binding !== stamp ||
        now > latest.deadline + 30000 ||
        alive(latest.executor) ||
        !recoverLocal(db, file, latest, c, task.id)
      )
        return false
    }
    function applyFlightPacket() {
      const entry = db
        .prepare('SELECT packet,checksum,received,rev FROM core_flights WHERE id=?')
        .get(c.id) as { packet: string; checksum: string; received: number | null; rev: number } | undefined
      if (!entry?.packet || entry.checksum !== digest(stamp + entry.packet)) return unknown
      const p = JSON.parse(entry.packet)
      rev = entry.rev
      let rows: import('../contracts.mjs').TerminalEntry[] = []
      if (p.session?.id && p.seq > last) {
        rows = db
          .prepare(`SELECT seq,at,channel,text FROM core_terminal WHERE task_id=? AND invocation_id=?
            AND workspace_id=? AND agent_id=? AND node_id=? AND seq>? AND seq<=? ORDER BY seq`)
          .all(task.id, c.id, p.session.id, c.agentId, c.nodeId, last, p.seq) as typeof rows
        last = p.seq
      }
      apply(p, rows, rev)
      if (entry.received) return p.result ?? unknown
    }
    async function awaitStoppedReceipt(r: {
      sent: unknown
      sealed: unknown
      reply: string
      checksum: string
      receiver: number
    }) {
      // begin() and stop share one SQLite fence. Once stopped, an unsent
      // receiver can no longer acquire permission to contact the provider.
      if (r.sent == null) return { status: 'not_started', reason: 'EXECUTION_INTERRUPTED' }
      if (r.sealed) {
        if (!r.reply || digest(stamp + r.reply) !== r.checksum) return unknown
        try {
          return JSON.parse(r.reply).result ?? unknown
        } catch {
          return unknown
        }
      }
      waitingSince ??= Date.now()
      if (!r.receiver || Date.now() - waitingSince >= 10000) return unknown
      if (!alive(r.receiver)) {
        if (stopping.get(c.id, task.id, process.pid, stamp)?.sealed) return
        return unknown
      }
      await wait(85)
      return
    }
    async function stopPendingFlight(h: { stop: unknown }) {
      if (
        (signal.aborted || h.stop) &&
        c.providerId === 'antigravity' &&
        c.connection.connectionId === 'agy'
      ) {
        const r = stopping.get(c.id, task.id, process.pid, stamp) as
          | Parameters<typeof awaitStoppedReceipt>[0]
          | undefined
        if (r) {
          const stopped = await awaitStoppedReceipt(r)
          return stopped ?? null
        }
      }
    }
    function validHandle(h: ReturnType<typeof handle>): h is NonNullable<typeof h> {
      if (
        !h ||
        h.binding !== stamp ||
        h.owner !== process.pid ||
        task.orchestration.nodeStates[c.nodeId]?.currentAttemptId !== c.attemptId
      )
        return false
      return true
    }
    while (!closed()) {
      const h = handle(task, c)
      if (!validHandle(h)) return unknown

      if (signal.aborted && !h.stop) db.prepare('UPDATE core_flights SET stop=1 WHERE id=?').run(c.id)
      const stopped = await stopPendingFlight(h)
      if (stopped === null) continue
      if (stopped) return stopped

      if (h.rev !== rev || h.received) {
        const applyFlightPacketResult = applyFlightPacket()
        if (applyFlightPacketResult) return applyFlightPacketResult
      }
      const now = Date.now()
      const matchesHExecutorAlive = () => {
        return (
          (h.executor != null ? !alive(h.executor) : now - h.pulse > 20000) ||
          now > h.deadline + 30000 ||
          now - h.pulse > 60000
        )
      }
      if (matchesHExecutorAlive()) {
        const received = recoverFlight(now)
        if (received === true) continue
        if (received === false) return unknown
      }
      await wait(140)
    }
    return unknown
  }
  return {
    launch,
    take,
    observe,
    settle(task: JobRecord) {
      if (task.orchestration.status === 'cancelling')
        db.prepare('UPDATE core_flights SET stop=1 WHERE task=? AND consumed IS NULL').run(task.id)
      if (!owned.size) return
      for (const c of task.orchestration.invocations) {
        if (!owned.has(c.id) || c.status === 'running') continue
        db.prepare(`UPDATE core_lookup SET contract=NULL,checksum=NULL WHERE id=?
          AND EXISTS(SELECT 1 FROM core_flights WHERE id=? AND owner=? AND consumed IS NULL)`).run(
          c.id,
          c.id,
          process.pid
        )
        db.prepare(`UPDATE core_inbox SET reply=NULL,checksum=NULL,permit=NULL WHERE id=?
          AND EXISTS(SELECT 1 FROM core_flights WHERE id=? AND owner=? AND consumed IS NULL)`).run(
          c.id,
          c.id,
          process.pid
        )
        db.prepare(
          'UPDATE core_flights SET packet=NULL,checksum=NULL,ticket=NULL,stop=1,consumed=? WHERE id=? AND owner=? AND consumed IS NULL'
        ).run(Date.now(), c.id, process.pid)
      }
    },
    committed(task: JobRecord) {
      if (owned.size)
        for (const c of task.orchestration.invocations) if (c.status !== 'running') owned.delete(c.id)
    },
    close() {
      for (const id of owned)
        db.prepare('UPDATE core_flights SET owner=0 WHERE id=? AND owner=? AND consumed IS NULL').run(
          id,
          process.pid
        )
      owned.clear()
    },
  }
}
