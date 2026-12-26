import type { Task, Entry } from '../services/core'
type Call = Task['orchestration']['invocations'][number]
const number = (v?: number | null) => (v == null ? '未知' : v.toLocaleString('zh-CN'))
export const pending = (entry?: Entry) =>
  !!entry && ['pending_usage', 'pending_bill', 'unresolved'].includes(entry.phase)

export function callUsage(c: Call, entry?: Entry) {
  const input = entry?.inputTokens ?? c.usage?.input
  const output = entry?.outputTokens ?? c.usage?.output
  const cached = entry?.cachedInputTokens ?? c.usage?.cached
  // A corrected input count cannot be paired with an old provider cache receipt.
  const known =
    input != null &&
    input > 0 &&
    cached != null &&
    cached >= 0 &&
    cached <= input &&
    (c.usage?.input == null || input === c.usage.input)
  return { input, output, cached: known ? cached : undefined }
}
export function usage(calls: Call[], ledger: Entry[]) {
  let input = 0,
    output = 0,
    read = 0,
    base = 0,
    known = 0,
    counted = 0,
    grouped = 0
  const entries = new Map(ledger.map((e) => [e.invocationId, e]))
  for (const call of calls) {
    const entry = entries.get(call.id)
    const u = callUsage(call, entry)
    if (entry?.sessionRemainder) {
      const extra = entry.sessionRemainder
      input += extra.input
      output += extra.output
      grouped += extra.turns
    }
    if (u.input != null && u.output != null) {
      input += u.input
      output += u.output
      counted++
    }
    if (u.cached != null && u.input != null) {
      read += u.cached
      base += u.input
      known++
    }
  }
  const rate = base
    ? `${((100 * read) / base).toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%`
    : '未知'
  const tokens = counted || grouped ? number(input + output) : '未知'
  const coverage = `${known}/${calls.length}`
  const duration = calls.reduce(
    (total, c) =>
      total + (c.startedAt && c.endedAt ? Math.max(0, Date.parse(c.endedAt) - Date.parse(c.startedAt)) : 0),
    0
  )
  const receipts = calls.map((c) => entries.get(c.id))
  const fees = (key: 'estimatedCny' | 'billedCny') => {
    const amounts = receipts.map((r) => r?.[key]).filter((v): v is number => v != null)
    return amounts.length
      ? '¥' +
          Number(amounts.reduce((a, b) => a + b, 0).toFixed(6)) +
          ' (' +
          amounts.length +
          '/' +
          calls.length +
          ')'
      : '未知'
  }
  return {
    rate,
    tokens,
    counted,
    unknown: receipts.filter(pending).length,
    missing: receipts.filter((r, i) => {
      const u = callUsage(calls[i], r)
      return pending(r) && (u.input == null || u.output == null)
    }).length,
    coverage,
    partial: known > 0 && known < calls.length,
    detail:
      '单轮回执 ' +
      counted +
      '/' +
      calls.length +
      ' 次' +
      (grouped ? ` · 会话补计 ${grouped} 轮` : '') +
      ' · 输入 ' +
      number(counted || grouped ? input : null) +
      ' · 输出 ' +
      number(counted || grouped ? output : null) +
      ' · 缓存命中 ' +
      rate +
      (known ? `（${number(read)} / ${number(base)} 输入 Token）` : '') +
      ' · 缓存覆盖 ' +
      coverage +
      ' 次 · 累计 ' +
      (duration / 1000).toFixed(1) +
      ' 秒 · 实扣 ' +
      fees('billedCny') +
      ' · 预估 ' +
      fees('estimatedCny'),
  }
}
