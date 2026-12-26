import { DatabaseSync } from 'node:sqlite'

// Recreate deterministic questions in new channels. Do not read or retry a
// previous request, even when its usage was never settled.
export function repairCases(args: string[]) {
  const ids = args.map(Number)
  if (
    args.length < 1 ||
    args.length > 8 ||
    new Set(ids).size !== ids.length ||
    !args.every((value) => /^(?:0|[1-9]\d{0,3})$/.test(value))
  )
    throw Error('Expected one to eight distinct repair case indices in [0,9999]')
  return ids
}

export type RelayMessage = {
  id: string
  kind: string
  text: string
  sender: string
  quote?: string | null
  target?: string | null
  relay?: { candidate?: string; reworks?: number; kind: string }
}

export function hasUsage(step: { phase: string; input: number | null; output: number | null }) {
  return (
    step.phase === 'usage_recorded' &&
    Number.isSafeInteger(step.input) &&
    Number.isSafeInteger(step.output) &&
    (step.input ?? 0) > 0 &&
    (step.output ?? 0) > 0
  )
}

export function gradeRepair(messages: RelayMessage[], author: string, reviewer: string) {
  const replies = messages.filter((message) => message.kind === 'reply')
  const transfers = messages.filter((message) => message.kind === 'relay')
  const round = messages.find((message) => message.relay)?.relay
  const order = [author, reviewer, author, reviewer]
  const firstZero = replies[0]?.text.trim() === '0'
  const revision =
    author !== reviewer &&
    round?.reworks === 1 &&
    replies.length === order.length &&
    replies.every((reply, index) => reply.sender === order[index] && !!reply.text.trim()) &&
    transfers.length === order.length - 1 &&
    transfers.every(
      (handoff, index) =>
        handoff.sender === order[index] &&
        handoff.target === order[index + 1] &&
        replies[index + 1].quote === handoff.id
    ) &&
    round.candidate === replies[2].id
  return { firstZero, revision }
}

export function loadRange(args: string[]) {
  const [width, offset] = args.map(Number)
  if (args.length !== 2 || ![4, 8].includes(width) || !Number.isInteger(offset) || offset < 4 || offset > 180)
    throw Error('Expected width 4 or 8 and a fresh case offset in [4,180]')
  return Array.from({ length: width }, (_, i) => offset + i)
}

export function overlap(intervals: { start: number; end: number }[]) {
  const events = intervals.flatMap(({ start, end }) =>
    end > start
      ? [
          [start, 1],
          [end, -1],
        ]
      : []
  )
  events.sort(([a, x], [b, y]) => a - b || x - y)
  let peak = 0,
    active = 0
  for (const [, change] of events) {
    active += change
    peak = Math.max(peak, active)
  }
  return peak
}
function timingStats(rows: Record<string, import('node:sqlite').SQLOutputValue>[]) {
  const times = rows
    .map((row) => row.duration)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    .sort((a, b) => a - b)
  const quantile = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null
  const intervals = rows.map((row) => ({
    start: Date.parse(String(row.start)),
    end: Date.parse(String(row.end)),
  }))
  return {
    peak: overlap(intervals),
    p50: quantile(0.5),
    p95: quantile(0.95),
    max: quantile(1),
    timed: times.length,
    extended: rows.filter((r) => r.extended).length,
    timeouts: rows.filter((r) => r.timeout).length,
  }
}
function ledger(file: string) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db
      .prepare(`SELECT model,phase,input_tokens AS input, output_tokens AS output,
 json_extract(snapshot,'$.channelId') AS channel,
 json_extract(snapshot,'$.reservedAt') AS start, updated_at AS end,
 json_extract(snapshot,'$.timing.elapsedMs') AS duration,
 json_extract(snapshot,'$.timing.timeout') AS timeout,
 json_extract(snapshot,'$.timing.extended') AS extended
 FROM core_ledger WHERE invocation_id GLOB 'chat-*' ORDER BY rowid`)
      .all()
  } finally {
    db.close()
  }
}
export async function wave(
  cases: number[],
  run: (index: number) => Promise<unknown>,
  file: string,
  records: { index: number; passed: boolean }[]
) {
  const started = Date.now()
  const settled = await Promise.allSettled(cases.map((index) => run(index)))
  const rows = ledger(file)
  const counts = new Map()
  for (const row of rows) counts.set(row.channel, (counts.get(row.channel) ?? 0) + 1)
  const groups = counts.size
  const pending = rows.filter((r) => r.phase !== 'usage_recorded').length
  const stats = timingStats(rows)
  const byModel = [...new Set(rows.map((row) => row.model))].map((model) => {
    const calls = rows.filter((row) => row.model === model)
    return { model, calls: calls.length, ...timingStats(calls) }
  })
  const failed = cases.filter((index, i) => {
    const samples = records.filter((row) => row.index === index)
    return settled[i].status === 'rejected' || samples.length !== 1 || !samples[0].passed
  })
  const complete = cases.length - failed.length
  const passed =
    records.length === cases.length &&
    failed.length === 0 &&
    !pending &&
    stats.timeouts === 0 &&
    rows.every(
      (row) =>
        typeof row.input === 'number' && row.input > 0 && typeof row.output === 'number' && row.output > 0
    ) &&
    stats.timed === rows.length &&
    groups === cases.length &&
    !counts.has(null) &&
    [...counts.values()].every((n) => n === 4) &&
    stats.peak === cases.length
  return {
    wave: cases.length,
    passed,
    complete,
    failed,
    groups,
    calls: rows.length,
    pending,
    ...stats,
    byModel,
    elapsedMs: Date.now() - started,
  }
}
