import { unpackTask } from '../../backend/src/orchestration/taskStorage.mts'
// Read-only independent cross-check for an already finished, isolated live workbench run.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
const dir = path.resolve(process.argv[2]),
  output = path.resolve(
    import.meta.dirname,
    path.basename(dir).startsWith('continuity-') ? '../build/v252' : '../build/v251',
    path.basename(dir)
  )
const read = async (name: string) => JSON.parse(await readFile(path.join(dir, `${name}.json`), 'utf8'))
type Receipt = {
  id: string
  task: string
  seq: number
  node: string
  agent: string
  workspace: string
  channel: string
  received: number
  at: string
}
type Comparison = { attempt: string; pairs: number; follow: string; member: string }
type Frame = {
  t: number
  status: string
  compare: Comparison
  streams: { agent: string; status: string; rows: [string, number, string][] }[]
  graph: { members: [string, string][]; nodes: string[][] }
}
type Snapshot = {
  compare: Comparison
  canvas: { nodes: string[] }
  lanes: { id: string; status: string; rows: string[] }[]
}
type Cut = {
  connections: number
  stage: string
  start: number
  noticed: number
  end: number
  reconnected: number
  before: Snapshot
  offline: Snapshot
  after: Snapshot
  missed: number
  restored: number
}
type Attempt = { id: string; endedAt: string; agentId: string; files?: object }
type Call = {
  id: string
  agentId: string
  nodeId: string
  displayName: string
  status: string
  origin: string
  usage: { input: number; output: number }
  endedAt: string
  native: { id: string }
  terminal?: { seq: number; channel: string; at: string }[]
}
const { events, frames, errors }: { events: Receipt[]; frames: Frame[]; errors: unknown[] } =
  await read('views')
const { totals } = await read('metrics'),
  proof = await read('proof'),
  base = await read('baseline')
const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
const tasks = db.prepare('SELECT body FROM core_tasks').all()
assert.equal(tasks.length, 1)
const {
  id,
  orchestration: s,
}: {
  id: string
  orchestration: {
    status: string
    invocations: Call[]
    attempts: Attempt[]
    assignments: Record<string, string>
    plan: { nodes: { id: string }[] }
    approvals: { gate: string }[]
    testResult: { tests: unknown }
    repairs?: unknown[]
  }
} = unpackTask(db, String(tasks[0].body))
const ledger = db
  .prepare('SELECT invocation_id,agent_id,phase,input_tokens,output_tokens FROM core_ledger WHERE task_id=?')
  .all(id)
db.close()
assert.equal(id, proof.id)
assert.equal(s.status, 'completed')
assert.equal(s.invocations.length, ledger.length)
assert.deepEqual(errors, [])
const results: Record<string, Record<string, number>> = {}
for (const c of s.invocations) {
  assert.equal(c.status, 'succeeded')
  assert.equal(c.origin, 'measured')
  const row = ledger.find((r) => r.invocation_id === c.id)
  assert(row)
  assert.equal(row.agent_id, c.agentId)
  assert.equal(row.input_tokens, c.usage.input)
  assert.equal(row.output_tokens, c.usage.output)
  results[c.agentId] ??= {
    calls: 0,
    tokens: 0,
    lines: 0,
    sse: 0,
    displayed: 0,
    live: 0,
    duplicates: 0,
    pending: 0,
  }
  const entry = results[c.agentId]
  assert(typeof row.input_tokens === 'number' && typeof row.output_tokens === 'number')
  entry.calls++
  entry.tokens += row.input_tokens + row.output_tokens
  if (row.phase === 'pending_bill') entry.pending++
  for (const line of c.terminal ?? []) {
    entry.lines++
    const messages = events.filter((e) => e.id === c.id && e.seq === line.seq)
    assert.equal(messages.length, 1)
    entry.sse++
    const msg = messages[0]
    assert.equal(msg.task, id)
    assert.equal(msg.node, c.nodeId)
    assert.equal(msg.agent, c.agentId)
    assert.equal(msg.workspace, c.native.id)
    assert.equal(msg.channel, line.channel)
    let first: { t: number } | undefined
    for (const frame of frames) {
      for (const stream of frame.streams) {
        const rows = stream.rows.filter((r) => r[0] === c.id && r[1] === line.seq)
        if (rows.length) {
          assert.equal(stream.agent, c.agentId)
          if (rows.length > 1) entry.duplicates++
          assert.equal(rows[0][2], line.channel)
          first ??= frame
        }
      }
    }
    assert(first)
    entry.displayed++
    if (first.t <= Date.parse(c.endedAt)) entry.live++
  }
  assert.equal(entry.duplicates, 0)
}
const perMember = Object.values(results)
assert.equal(perMember.length, 3)
assert.equal(
  totals.tokens,
  perMember.reduce((a, b) => a + b.tokens, 0)
)
assert.equal(
  events.length,
  perMember.reduce((a, b) => a + b.lines, 0)
)
const order = s.attempts.filter((a) => a.files).sort((a, b) => a.endedAt.localeCompare(b.endedAt))
const actual = [
  ...new Set(
    frames
      .filter((f) => f.compare.attempt && f.compare.pairs && f.compare.follow === 'true')
      .map((f) => f.compare.attempt)
  ),
]
const shown = actual.map((id) => {
  const attempt = order.find((a) => a.id === id)
  assert(attempt)
  return attempt.agentId
})
const expected = order.map((a) => a.agentId)
const orderMatches = JSON.stringify(order.map((a) => a.id)) === JSON.stringify(actual)
const sorted = events.map((e) => e.received - Date.parse(e.at)).sort((a, b) => a - b)
// The three clients render independently. Count cross-view agreement and bound
// observed recovery by the next agreeing sample instead of assuming atomic delivery.
const people = new Map(s.invocations.map((c) => [c.agentId, c.displayName]))
const agreement = frames.map((f) => {
  const members = new Map(f.graph.members)
  return (
    f.streams.length === people.size &&
    s.plan.nodes.every((node, i) => {
      const id = s.assignments[node.id],
        tone = f.graph.nodes[i + 1]?.[0]
      return (
        !!tone &&
        members.get(people.get(id) ?? '') === tone &&
        f.streams.find((c) => c.agent === id)?.status === tone
      )
    })
  )
})
const convergence = agreement.flatMap((ok, i) => {
  if (ok) return []
  const recovered = frames.find((_, j) => j > i && agreement[j])
  return [recovered ? recovered.t - frames[i].t : null]
})
const linked = frames.filter((_, i) => agreement[i])
const activity = s.plan.nodes.map((_node, i) => linked.some((f) => f.graph.nodes[i + 1]?.[0] === 'live'))
const sync = {
  matching: linked.length,
  total: frames.length,
  nextAgreementMs: convergence,
  activity,
  parallel: linked.some((f) => f.streams.filter((c) => c.status === 'live').length >= 2),
  withDiff: linked.some(
    (f) =>
      f.status === 'running' &&
      f.compare.pairs &&
      f.compare.follow === 'true' &&
      order.some((a) => a.id === f.compare.attempt && a.agentId === f.compare.member)
  ),
  finished: linked.some((f) => f.status === 'completed' && f.graph.nodes.every((n) => n[0] === 'done')),
}
const baseAudit = {
  sync,
  id,
  version: proof.version,
  baseline: createHash('sha256').update(JSON.stringify(base.original)).digest('hex'),
  results,
  totals,
  ledgerRows: ledger.length,
  events: events.length,
  frames: frames.length,
  expected,
  shown,
  orderMatches,
  sseMedianMs: sorted[Math.floor(sorted.length / 2)],
  sseMaxMs: sorted.at(-1),
  approvals: s.approvals.map((a) => a.gate),
  testCount: s.testResult.tests,
  repairs: s.repairs?.length ?? 0,
}
const audit: typeof baseAudit & {
  outages?: Array<{ stage: string; downMs: number; recoveredMs: number; restored: number }>
} = baseAudit
// Independently verify the interrupted observers against stored receipts, not
// the event list of the control browser or the live runner's pass/fail flag.
if (path.basename(dir).startsWith('continuity-')) {
  const { cuts, final, opens, denied }: { cuts: Cut[]; final: Snapshot; opens: number; denied: number } =
    await read('interruptions')
  assert.equal(cuts.length, 2)
  assert(opens >= 9 && denied > 0)
  const keys = (lane: string) =>
    s.invocations
      .filter((c) => c.agentId === lane)
      .flatMap((c) => (c.terminal ?? []).map((r) => ({ key: `${c.id}/${r.seq}`, time: Date.parse(r.at) })))
  assert.equal(final.lanes.length, people.size)
  assert.equal(final.compare.attempt, order.at(-1)?.id)
  assert.equal(final.compare.follow, 'true')
  assert(final.compare.pairs > 0 && final.canvas.nodes.every((n) => n === 'done'))
  for (const id of people.keys()) {
    const lane = final.lanes.find((l) => l.id === id)
    assert(lane)
    assert.equal(lane.status, 'done')
    assert.deepEqual(
      [...lane.rows].sort(),
      keys(id)
        .map((t) => t.key)
        .sort()
    )
  }
  function rows(snapshot: Snapshot, id: string) {
    const lane = snapshot.lanes.find((l) => l.id === id)
    assert(lane)
    return lane.rows
  }
  audit.outages = cuts.map((c) => {
    assert.equal(c.connections, 3)
    assert(c.start <= c.noticed && c.noticed < c.end && c.end <= c.reconnected)
    assert.equal(c.after.compare.follow, 'true')
    let missing = 0
    for (const id of people.keys()) {
      const before = rows(c.before, id)
      const offline = rows(c.offline, id)
      const after = rows(c.after, id)
      assert(before.every((k) => offline.includes(k)))
      for (const { key, time } of keys(id)) {
        if (time > c.start && time < c.end) {
          assert(!offline.includes(key) && after.includes(key))
          missing++
        }
      }
    }
    assert.equal(missing, c.missed)
    assert.equal(missing, c.restored)
    return { stage: c.stage, downMs: c.end - c.start, recoveredMs: c.reconnected - c.end, restored: missing }
  })
}
console.log(JSON.stringify(audit))
await mkdir(output, { recursive: true })
await writeFile(path.join(output, 'audit.json'), JSON.stringify(audit, null, 2))
if (process.argv.includes('--require-order')) {
  assert(orderMatches)
  assert(activity.every(Boolean) && sync.parallel && sync.withDiff && sync.finished)
  assert(!convergence.includes(null))
  assert(perMember.every((m) => m.lines > 0 && m.lines === m.live))
}
