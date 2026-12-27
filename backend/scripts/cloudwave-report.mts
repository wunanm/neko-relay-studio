import type { Invocation, Repair } from './verification-evidence.mts'
import { unpackTask } from './verification-evidence.mts'
// Read the scheduler's durable state after exit. Export aggregate facts only.
import { DatabaseSync } from 'node:sqlite'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { estimate } from '../src/orchestration/settlement.mts'
import { sessionRemainders } from '../src/orchestration/ledger.mts'

const folder = process.argv[2]
const db = new DatabaseSync(path.join(folder, 'orchestration.sqlite'), { readOnly: true })
function readBenchmarkState() {
  try {
    const rows = db.prepare('SELECT body FROM core_tasks').all()
    if (rows.length !== 1) throw Error('Expected one benchmark task')
    return unpackTask(db, rows[0].body).orchestration
  } finally {
    db.close()
  }
}
const s = readBenchmarkState()
const grouped = sessionRemainders(s.invocations)
const calls = s.invocations.map((c: Invocation) => ({
  agent: c.agentId,
  kind: c.kind,
  status: c.status,
  step: c.nodeId,
  resumed: c.native?.resumed,
  reason: c.reason,
  assemblyMode: c.native?.assemblyMode,
  integrationBudget: c.integrationBudget,
  promptBytes: c.promptBytes,
  savedBytes: c.contextBytesSaved,
  usage: c.usage ?? null,
  group: grouped.get(c.id),
  estimateMicros: estimate(c),
  tools: c.activity
    ?.filter(
      (e) =>
        ['read', 'edit', 'list', 'test', 'search', 'command', 'build', 'mcp', 'resume'].includes(e.kind) &&
        e.status !== 'running'
    )
    .map((e) => [e.kind, e.status]),
}))
const totals: {
  input: number
  output: number
  cached: number
  estimateMicros: number
  tokens?: number
  separateCacheReads?: boolean
} = { input: 0, output: 0, cached: 0, estimateMicros: 0 }
for (const c of calls) {
  for (const usage of [c.usage, c.group])
    if (usage) {
      totals.input += usage.input
      totals.output += usage.output
      totals.cached += usage.cached ?? 0
    }
  totals.estimateMicros += c.estimateMicros ?? 0
}
totals.tokens = totals.input + totals.output
const sessions = new Map()
for (const c of s.invocations) {
  const n = c.native
  if (n?.threadId && n.checkpointId && Number.isSafeInteger(n.totals?.cacheRead))
    sessions.set(n.threadId, n.totals.cacheRead)
}
totals.separateCacheReads = [...sessions.values()].reduce((a, b) => a + b, 0)
const { status, target, desktop, mobile } = s.testResult?.visual ?? {}
const report = {
  status: s.status,
  totals,
  calls,
  recoveries: s.decisions.filter((d: { kind: string }) => d.kind === 'recovery').length,
  confirmations: s.invocations.filter((c: Invocation) => c.confirmedStoppedBy).length,
  approvals: s.approvals.map((a: { gate: string }) => a.gate),
  repairs: (s.repairs ?? []).map((r: Repair) => ({
    round: r.round,
    reason: r.reason,
    owners: r.owners,
    visualReserve: !!r.visualReserve,
    steps: r.nodeIds,
    reused: r.reused ?? [],
  })),
  views: s.testResult?.screenshots?.map(
    ({
      caseId,
      width,
      status,
      issues,
    }: {
      caseId: string
      width: number
      status: string
      issues: string[]
    }) => ({
      caseId,
      width,
      status,
      issues,
    })
  ),
  visual: {
    status,
    target,
    desktop,
    mobile,
    titles: s.testResult?.visual?.titles,
    observations: s.testResult?.visual?.observations,
  },
}
if (s.status === 'completed') {
  for (const name of [...s.project.files, ...s.project.references]) {
    if (s.documents[name] === null) {
      try {
        await readFile(path.join(folder, 'site', name))
        throw Error(`Expected absent ${name}`)
      } catch (e) {
        if (!(e instanceof Error) || !('code' in e) || e.code !== 'ENOENT') throw e
      }
      continue
    }
    const expected = s.documents[name] ?? s.project.source[name]
    if ((await readFile(path.join(folder, 'site', name), 'utf8')) !== expected)
      throw Error(`Delivery mismatch ${name}`)
  }
}
console.log(s.status, totals)
await writeFile(path.join(folder, 'metrics.json'), JSON.stringify(report, null, 2))
