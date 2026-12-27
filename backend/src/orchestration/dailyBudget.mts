import type { JobRecord, SqlStore } from '../contracts.mjs'
import { catSeat } from './drivers/antigravity/models.mts'
import { committedMicros } from './settlement.mts'

export function installBudgets(db: SqlStore) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS core_limits (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, body TEXT NOT NULL)'
  )
}
function check(ok: unknown): asserts ok {
  if (!ok)
    throw Object.assign(Error('预算应为正整数调用次数或非负人民币金额。'), {
      status: 400,
      code: 'INVALID_BUDGET',
    })
}
function cap(input: unknown) {
  check(
    input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.keys(input).every((k) => ['calls', 'cny'].includes(k))
  )
  const { calls, cny } = input as { calls?: number; cny?: number }
  check(calls === undefined || (Number.isSafeInteger(calls) && calls > 0))
  check(cny === undefined || (Number.isFinite(cny) && cny >= 0 && cny <= 1e8))
  return { calls, cny }
}
export function limits(db: SqlStore) {
  const row = db.prepare('SELECT version,body FROM core_limits WHERE id=1').get()
  return row
    ? { ...JSON.parse(String(row.body)), version: row.version }
    : { version: 0, day: {}, members: {} }
}
export function changeLimits(
  db: SqlStore,
  { day, members, version }: { day: unknown; members: unknown; version: number },
  ids: string[]
) {
  check(
    members && typeof members === 'object' && !Array.isArray(members) && Object.keys(members).length <= 128
  )
  const next = {
    day: cap(day),
    members: Object.fromEntries(
      Object.entries(members).map(([id, value]) => {
        check(ids.includes(id))
        return [id, cap(value)]
      })
    ),
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    if (limits(db).version !== version)
      throw Object.assign(Error('预算设置已更新，请重新读取。'), { status: 409, code: 'LIMIT_CONFLICT' })
    db.prepare('INSERT OR REPLACE INTO core_limits VALUES (1,?,?)').run(version + 1, JSON.stringify(next))
    db.exec('COMMIT')
    return { ...next, version: version + 1 }
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
function add(bucket: ReturnType<typeof empty>, micros: number | null) {
  bucket.calls++
  if (micros == null) bucket.unknown++
  else bucket.micros += micros
}
const empty = () => ({ calls: 0, micros: 0, unknown: 0 })
export function dailyUsage(db: SqlStore, now: string, task?: JobRecord) {
  const day = empty(),
    members = Object.create(null),
    date = now.slice(0, 10)
  const record = (id: string, amount: number | null) => {
    add(day, amount)
    const seat = catSeat(id)
    members[seat] ??= empty()
    add(members[seat], amount)
  }
  // Include a whole pending wave from the live transaction, replacing the persisted task.
  for (const row of db
    .prepare(`SELECT agent_id, reserved_micros, estimate_micros,
    json_extract(snapshot,'$.billedMicros') billed FROM core_ledger WHERE phase!='released'
    AND (task_id!=? OR json_extract(snapshot,'$.kind')='consultation') AND substr(coalesce(json_extract(snapshot,'$.reservedAt'),updated_at),1,10)=?`)
    .all(task?.id ?? '', date) as {
    agent_id: string
    billed: number | null
    reserved_micros: number | null
    estimate_micros: number | null
  }[]) {
    record(
      row.agent_id,
      row.billed ??
        (row.reserved_micros == null ? null : Math.max(row.reserved_micros, row.estimate_micros ?? 0))
    )
  }
  for (const c of task?.orchestration.invocations ?? []) {
    if (
      c.providerCallState === 'definitely_not_executed' ||
      (c.status === 'cancelled' && !c.providerCallStartedAt)
    )
      continue
    if ((c.reservedAt ?? c.providerCallStartedAt ?? c.startedAt ?? now).slice(0, 10) === date)
      record(c.agentId, c.billedMicros == null && !c.quote ? null : committedMicros(c))
  }
  return { day, members, date }
}
function checkBudgets(
  db: SqlStore,
  task: JobRecord | undefined,
  now: string,
  agents: string[],
  pricing?: { reservedMicros: number }
) {
  if (!db?.prepare) return
  const policy = limits(db)
  const seats = new Map()
  for (const agent of agents) {
    const seat = catSeat(agent)
    if (policy.members[seat]) seats.set(seat, (seats.get(seat) ?? 0) + 1)
  }
  if (!seats.size && !Object.keys(policy.day).length) return
  const usage = dailyUsage(db, now, task)
  const caps: [ReturnType<typeof cap>, ReturnType<typeof empty>, number][] = [
    [policy.day, usage.day, agents.length],
  ]
  for (const [seat, count] of seats) caps.push([policy.members[seat], usage.members[seat] ?? empty(), count])
  for (const [cap, used, calls] of caps) {
    if (cap.calls !== undefined && used.calls + calls > cap.calls) return 'DAILY_CALL_LIMIT'
    if (cap.cny === undefined) continue
    if (used.unknown || pricing?.reservedMicros == null) return 'DAILY_COST_UNKNOWN'
    if (used.micros + pricing.reservedMicros > Math.floor(cap.cny * 1e6)) return 'DAILY_COST_LIMIT'
  }
}
export function budgetIssue(
  db: SqlStore,
  task: JobRecord | undefined,
  now: string,
  agentId: string,
  pricing?: { reservedMicros: number }
) {
  return checkBudgets(db, task, now, [agentId], pricing)
}

// Count the full remaining consultation plan in one read. Each dispatch still
// rechecks its own reservation transaction, including concurrent spending.
export function consultationPlanIssue(db: SqlStore, agents: string[]) {
  return checkBudgets(db, undefined, new Date().toISOString(), agents, undefined)
}
