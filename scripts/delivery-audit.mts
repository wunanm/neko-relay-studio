// Offline only. One input is one run. Never combine retests or infer approval
// from an audit producer's legacy "merged" flag.
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

function auditRows(input: unknown): unknown[] {
  if (
    !input ||
    typeof input !== 'object' ||
    !('rows' in input) ||
    !Array.isArray(input.rows) ||
    !input.rows.length
  )
    throw Error('需要单轮非空 rows')
  return input.rows
}

function auditRow(row: unknown, seen: Set<string>) {
  if (!row || typeof row !== 'object') throw Error('缺少任务编号或单轮包含重复编号')
  const r = row as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id.trim() || seen.has(r.id))
    throw Error('缺少任务编号或单轮包含重复编号')
  seen.add(r.id)
  if (typeof r.status !== 'string' || !r.status.trim()) throw Error('缺少任务状态')
  if (r.types != null && !Array.isArray(r.types)) throw Error('检查记录格式不符')
  return {
    types: r.types,
    status: r.status,
    partialBuild: r.partialBuild,
    manual: r.manual,
    reason: r.reason,
    budgetReason: r.budgetReason,
    wire: r.wire,
  }
}

export function summarize(input: unknown) {
  const rows = auditRows(input)
  const seen = new Set<string>()
  let review = 0,
    partial = 0,
    manual = 0,
    unknownManual = 0,
    unknown = 0
  let calls = 0,
    missingCalls = 0,
    callLimit = 0,
    failedChecks = 0
  for (const row of rows) {
    const r = auditRow(row, seen)
    const ready = r.status === 'awaiting_merge_approval'
    if (ready) review++
    if (ready && (r.partialBuild === true || r.types?.includes('partial'))) partial++
    if (r.types?.includes('failed')) failedChecks++
    if (r.manual === true) manual++
    else if (r.manual !== false) unknownManual++
    if (r.reason === 'EXTERNAL_OUTCOME_UNKNOWN' || r.status === 'EXTERNAL_OUTCOME_UNKNOWN') unknown++
    if (r.reason === 'CALL_LIMIT' || r.budgetReason === 'CALL_LIMIT') callLimit++
    if (typeof r.wire === 'number' && Number.isSafeInteger(r.wire) && r.wire >= 0) calls += r.wire
    else missingCalls++
  }
  return {
    tasks: seen.size,
    awaitingReview: review,
    limitedReview: partial,
    failedCheckRows: failedChecks,
    manualRows: manual,
    unrecordedManualRows: unknownManual,
    knownCalls: calls,
    missingCallRows: missingCalls,
    callLimitRows: callLimit,
    unresolvedOutcomeRows: unknown,
    verifiedDeliveries: null,
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) throw Error('请指定一份单轮审计 JSON')
    const file = process.argv[2]
    const stat = statSync(file)
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error('需要 8 MiB 以内的普通文件')
    const data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    console.log(JSON.stringify(summarize(data), null, 2))
  } catch (error) {
    console.error(
      error instanceof SyntaxError ? '无效审计 JSON' : error instanceof Error ? error.message : '审计失败'
    )
    process.exitCode = 1
  }
}
