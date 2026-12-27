import { unpackTask } from '../../backend/src/orchestration/taskStorage.mts'
// Reconcile a completed, isolated restart run without reopening its scheduler.
import { DatabaseSync } from 'node:sqlite'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import assert from 'node:assert/strict'
const dir = path.resolve(process.argv[2])
const load = async (name: string) => JSON.parse(await readFile(path.join(dir, `${name}.json`), 'utf8'))
const [rawViews, history, proof, accounts] = await Promise.all(
  ['restart-views', 'restart-history', 'proof', 'accounts'].map(load)
)
const views: {
  errors: unknown[]
  packets: [string, number][]
  stops: { phase: number; rows: unknown[]; at: number }[]
  ready: { at: number; restored: number }[]
  frames: {
    v: {
      compare: { id: string; pairs: number; follow: string }
      board: { members: string[][]; nodes: string[] }
      lanes: { member: string; status: string; rows: unknown[] }[]
    }
  }[]
} = rawViews
const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
const tasks = db.prepare('SELECT body FROM core_tasks').all()
assert.equal(tasks.length, 1)
const task = unpackTask(db, String(tasks[0].body)),
  s: {
    status: string
    invocations: {
      id: string
      agentId: string
      nodeId: string
      origin: string
      status: string
      native: { id: string; checkpointId: string }
      usage: { input: number; output: number }
    }[]
    attempts: { files?: object; endedAt: string; id: string; agentId: string }[]
    decisions: { invocationId: string; kind: string; at: string }[]
  } = task.orchestration
const rows = db.prepare('SELECT * FROM core_terminal ORDER BY id').all()
const ledger = db
  .prepare('SELECT invocation_id,agent_id,input_tokens,output_tokens FROM core_ledger WHERE task_id=?')
  .all(task.id)
db.close()
assert.equal(s.status, 'completed')
assert.equal(accounts.id, task.id)
assert.equal(ledger.length, s.invocations.length)
assert.equal(new Set(ledger.map((r) => r.invocation_id)).size, ledger.length)
let tokens = 0
for (const call of s.invocations) {
  const entry = ledger.find((r) => r.invocation_id === call.id)
  assert(entry)
  assert.equal(entry.agent_id, call.agentId)
  assert.equal(call.origin, 'measured')
  assert.equal(call.status, 'succeeded')
  assert.equal(entry.input_tokens, call.usage.input)
  assert.equal(entry.output_tokens, call.usage.output)
  assert(typeof entry.input_tokens === 'number' && typeof entry.output_tokens === 'number')
  tokens += entry.input_tokens + entry.output_tokens
}
assert.equal(tokens, accounts.totals.tokens)
assert.deepEqual(views.errors, [])
assert.equal(views.packets.length, rows.length)
const seen = new Set(views.packets.map(([id, n]: [string, number]) => `${id}/${n}`))
assert.equal(seen.size, rows.length)
const byMember: Record<string, number> = {},
  counts: Record<string, number> = {}
const records = rows.map(({ id, text, ...r }) => {
  const c = s.invocations.find((c) => c.id === r.invocation_id)
  assert(c)
  assert.equal(r.task_id, task.id)
  assert.equal(c.agentId, r.agent_id)
  assert.equal(c.nodeId, r.node_id)
  assert.equal(c.native.id, r.workspace_id)
  assert.equal(r.seq, (counts[c.id] ?? 0) + 1)
  counts[c.id] = Number(r.seq)
  assert(seen.has(`${c.id}/${r.seq}`))
  byMember[c.agentId] = (byMember[c.agentId] ?? 0) + 1
  return { ...r, hash: createHash('sha256').update(JSON.stringify(text)).digest('hex') }
})
assert.equal(history.total, rows.length)
assert.deepEqual(
  counts,
  Object.fromEntries(history.reads.map((r: { id: string; count: number }) => [r.id, r.count]))
)
assert.equal(new Set(proof.processes).size, 3)
const restarts = []
assert.equal(views.stops.length, 2)
for (const stop of views.stops) {
  const marker = await load(`stop${stop.phase}`),
    exit = await load(`exit${stop.phase}`)
  const next = views.ready[stop.phase + 1]
  assert.equal(marker.pid, exit.pid)
  assert.equal(proof.processes[stop.phase], exit.pid)
  assert(exit.killed && (exit.signal === 'SIGKILL' || exit.code !== 0))
  assert.deepEqual(records.slice(0, stop.rows.length), stop.rows)
  assert.equal(next.restored, stop.rows.length)
  const validation = s.decisions.find(
    (d) => d.invocationId === marker.call && ['localValidation', 'toolContinuation'].includes(d.kind)
  )
  assert(validation)
  assert.deepEqual(
    s.invocations.slice(0, marker.count).map((c) => c.id),
    marker.calls
  )
  assert.equal(s.invocations.find((c) => c.id === marker.call)?.native.checkpointId, marker.checkpointId)
  restarts.push({
    pid: exit.pid,
    signal: exit.signal,
    step: marker.node,
    rows: next.restored,
    receiptToValidationMs: Date.parse(validation.at) - marker.at,
    exitObservedToUiVerifiedMs: next.at - stop.at,
  })
}
const actual = [
  ...new Set(
    views.frames.filter((f) => f.v.compare.pairs && f.v.compare.follow === 'true').map((f) => f.v.compare.id)
  ),
]
const expected = s.attempts.filter((a) => a.files).sort((a, b) => a.endedAt.localeCompare(b.endedAt))
assert.deepEqual(
  actual,
  expected.map((a) => a.id)
)
const peak = Math.max(...views.frames.map((f) => f.v.board.members.filter((m) => m[1] === 'live').length))
assert(peak >= 2)
const verified = views.frames.some(
  (f) =>
    f.v.board.nodes.every((n) => n === 'done') &&
    f.v.board.nodes.length === 5 &&
    f.v.lanes.length === 3 &&
    f.v.lanes.every((l) => l.status === 'done' && l.rows.length === byMember[l.member])
)
assert(verified)
const report = {
  task: task.id,
  elapsedMs: Date.parse(task.updatedAt) - Date.parse(task.createdAt),
  tokens,
  calls: ledger.length,
  restarts,
  byMember,
  total: rows.length,
  uniquePackets: seen.size,
  checkpoints: expected.map((a) => a.agentId),
  peak,
  frames: views.frames.length,
  finalAgreement: verified,
}
console.log(report)
const out = path.resolve(import.meta.dirname, '../build/v253', path.basename(dir))
await mkdir(out, { recursive: true })
await writeFile(path.join(out, 'audit.json'), JSON.stringify(report, null, 2))
