import type { JobState, JobRecord, TokenCount } from '../contracts.mjs'
import type { SqlStore } from '../contracts.mjs'
// One row per finished task, separate from per-member evidence. No prompts, paths or account IDs.
export function median(values: unknown[]) {
  const ordered = values
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    .sort((a: number, b: number) => a - b)
  const n = ordered.length
  return n ? (ordered[(n - 1) >> 1] + ordered[n >> 1]) / 2 : null
}

function total<T>(items: T[], value: (item: T) => number | undefined) {
  if (!items.length) return null
  let sum = 0
  for (const item of items) {
    const amount = value(item)
    if (amount === undefined || !Number.isFinite(amount)) return null
    sum += amount
  }
  return sum
}
const finished = new Set(['completed', 'failed', 'needs_revision'])
const humanActions = new Set([
  'approval',
  'select',
  'test',
  'pause',
  'resume',
  'recover',
  'replan',
  'amend',
  'reconcile',
])
const cohort = (row: { origin: unknown; type: string; level: unknown; check: unknown }) =>
  JSON.stringify([row.origin, row.type, row.level, row.check])
export function originOf(calls: { origin?: string }[]) {
  const origins = new Set<string>(calls.map((c: { origin?: string }) => c.origin ?? 'legacy'))
  return origins.size > 1 ? 'mixed' : (origins.values().next().value ?? 'legacy')
}

// Execution and acceptance are independent. A native workspace can still use
// the same built-in Node tests as a snapshot task.
function acceptance(s: JobState) {
  const p = s.project
  if (p?.projectTests) return p.projectTests.id
  if (p?.pytest) return 'pytest'
  if (p?.python) return 'functions'
  if (p?.live) return 'live'
  if (p?.suite?.cases?.some((c: { kind: string }) => c.kind === 'browser')) return 'browser'
  if (p?.test || p?.suite) return 'node'
  return s.workflow === 'independent_review' ? 'review' : p ? 'files' : 'text'
}

export function taskOutcome(task: JobRecord) {
  const s = task.orchestration
  const eligible = finished.has(s.status)
  if (!s.plan || (!eligible && !['blocked', 'cancelled'].includes(s.status))) return null
  const calls = s.invocations.filter((c) => c.startedAt && c.providerCallState !== 'definitely_not_executed')
  if (!calls.length) return null
  const paid = calls.filter((c) => c.quote || c.externalBilling || c.billedMicros != null)
  const usage = calls.filter((c): c is typeof c & { usage: TokenCount } =>
    [c.usage?.input, c.usage?.output].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
  )
  const cache = usage.filter(
    (c) =>
      typeof c.usage.cached === 'number' && Number.isFinite(c.usage.cached) && c.usage.cached <= c.usage.input
  )
  const events = s.events ?? []
  const end =
    events.findLast(
      (e) => e.payload && 'status' in e.payload && e.payload.status === s.status && e.kind !== 'reconcile'
    )?.at ?? task.updatedAt
  const elapsed = Date.parse(end) - Date.parse(task.createdAt)
  const checks = (s.evidence ?? []).filter(
    (e: { source: string; gateId: string }) =>
      e.source === 'engine' && ['node_test', 'browser_test', 'build', 'project_scripts'].includes(e.gateId)
  )
  const reviewed = (s.reviews ?? []).filter((r) => r.passed || r.reason)
  const failed =
    checks.some((e) => e.status === 'failed' && 'failure' in e && e.failure) ||
    reviewed.some((r: { passed: boolean }) => !r.passed) ||
    s.attempts.some((a) => a.checks?.some((c) => c.passed === false))
  const verified =
    checks.some(
      (e) =>
        e.status === 'passed' &&
        e.validity === 'valid' &&
        e.planVersion === s.planVersion &&
        e.subject?.treeHash === s.subjectHash &&
        ['node_test', 'browser_test'].includes(e.gateId)
    ) || reviewed.some((r) => r.passed && r.subjectHash === s.subjectHash)
  const reworks = s.repairs?.length ?? 0
  const check = acceptance(s)
  const execution = !s.project
    ? 'text'
    : s.project.nativeBase || calls.some((c) => c.native)
      ? 'native'
      : s.planning?.native
        ? 'unstarted'
        : 'snapshot'
  const actions = events.filter(
    (e) =>
      (['local-user', 'desktop'].includes(e.actor ?? '') || e.actor?.startsWith('phone:')) &&
      humanActions.has(e.kind)
  )
  const approvals = actions.filter((e) => e.kind === 'approval').length
  const origin = originOf(calls)
  return {
    origin,
    eligible,
    type: s.plan.taskType ?? 'unknown',
    level: s.plan.complexity ?? 'unknown',
    check,
    execution,
    strategy: s.plan.strategy,
    preference: s.policy.preference,
    mode: s.planning?.team?.mode ?? s.mode,
    members: new Set(calls.map((c) => c.agentId)).size,
    completed: s.status === 'completed',
    first: !eligible
      ? null
      : failed || reworks > 0
        ? false
        : verified && s.status === 'completed'
          ? true
          : null,
    reworks,
    elapsedMs: elapsed >= 0 ? elapsed : null,
    interventions: actions.length,
    approvals,
    adjustments: actions.length - approvals,
    calls: calls.length,
    measured: usage.length,
    tokens: usage.length === calls.length ? total(usage, (c) => c.usage.input + c.usage.output) : null,
    cached: total(cache, (c) => c.usage.cached),
    cacheInput: total(cache, (c) => c.usage.input),
    cacheCalls: cache.length,
    paid: paid.length,
    billed: paid.filter((c) => Number.isFinite(c.billedMicros)).length,
    billedMicros: total(paid, (c) => c.billedMicros),
    savedBytes: total(calls, (c) => c.contextBytesSaved),
    promptBytes: total(calls, (c) => c.promptBytes),
  }
}

export function totals(rows: { first: unknown; completed: unknown }[]) {
  const verified = rows.filter((r: { first: unknown }) => r.first !== null)
  const metrics = [
    'reworks',
    'elapsedMs',
    'interventions',
    'approvals',
    'adjustments',
    'tokens',
    'billedMicros',
    'savedBytes',
  ] as const
  const values: Partial<Record<(typeof metrics)[number], { n: number; value: number | null }>> = {}
  for (const k of metrics) {
    const available = rows.map((r: Record<string, unknown>) => r[k]).filter(Number.isFinite)
    values[k] = { n: available.length, value: median(available) }
  }
  return {
    count: rows.length,
    completed: rows.filter((r: { completed: unknown }) => r.completed).length,
    passed: verified.filter((r: { first: unknown }) => r.first).length,
    verified: verified.length,
    ...values,
  }
}

type Outcome = NonNullable<ReturnType<typeof taskOutcome>>
export function comparison(current: Outcome, peers: Outcome[]) {
  const splits = new Map()
  for (const row of peers) {
    const key = JSON.stringify([row.execution, row.strategy, row.mode, row.preference, row.members])
    if (!splits.has(key)) splits.set(key, [])
    splits.get(key).push(row)
  }
  return {
    current,
    baseline: totals(peers),
    groups: [...splits.values()]
      .map((rows) => {
        const { execution, mode, strategy, preference, members } = rows[0]
        return { execution, mode, strategy, preference, members, ...totals(rows) }
      })
      .sort((a, b) => b.count - a.count),
  }
}

export function installOutcomes(db: SqlStore) {
  const missing = !db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='core_outcomes'")
    .get()
  db.exec(`CREATE TABLE IF NOT EXISTS core_outcomes (
    task_id TEXT PRIMARY KEY REFERENCES core_tasks(id) ON DELETE CASCADE,
    cohort TEXT NOT NULL, metrics TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS outcome_peers ON core_outcomes(cohort);`)
  const remove = db.prepare('DELETE FROM core_outcomes WHERE task_id=?')
  const save = db.prepare('INSERT INTO core_outcomes VALUES(?,?,?)')
  const peers = db.prepare('SELECT metrics FROM core_outcomes WHERE cohort=? AND task_id<>?')
  // Reindex pre-3.0 rows from their original task bodies on upgrade. Keep the
  // schema backward-compatible so a 2.6 backup never needs a destructive migration.
  const fresh =
    missing ||
    !!db
      .prepare("SELECT 1 FROM core_outcomes WHERE json_extract(metrics,'$.execution') IS NULL LIMIT 1")
      .get()
  return {
    fresh,
    index(task: JobRecord, generation: unknown) {
      remove.run(task.id)
      if (!task.orchestration.attempts.every((a) => (a.learningGeneration ?? 0) === generation)) return
      const row = taskOutcome(task)
      if (row?.eligible && ['measured', 'simulation'].includes(row.origin))
        save.run(task.id, cohort(row), JSON.stringify(row))
    },
    compare(task: JobRecord, enabled: boolean) {
      const row = taskOutcome(task)
      if (!row) return { current: null }
      const rows =
        enabled && row.eligible
          ? peers.all(cohort(row), task.id).map((r) => JSON.parse(String(r.metrics)))
          : []
      return { enabled, ...comparison(row, rows) }
    },
    clear() {
      db.exec('DELETE FROM core_outcomes')
    },
  }
}
