import { randomUUID } from 'node:crypto'
import type { JobRecord, JobState, SqlStore, TokenCount } from '../contracts.mjs'
import { required } from '../required.mts'
import { budgetIssue } from './dailyBudget.mts'
import { consultationAgent } from './drivers/legacyModels.mts'
import { CompletionTrace } from './drivers/shared/completionTrace.mts'

const conflict = (message: string) => Object.assign(Error(message), { status: 409 })

// Channels share only the public task projection. Never include raw
// terminal rows, file bodies, tool responses, credentials or agent reasoning.
export function collaborationRecords(state: JobState) {
  const rows = []
  for (const c of state.invocations ?? []) {
    const note = [c.nodeId, c.status, c.publicSummary].filter(Boolean).join(' · ')
    rows.push({ at: c.endedAt ?? c.startedAt ?? '', row: [c.agentId, c.kind, note.slice(0, 1000)] })
  }
  for (const [node, h] of Object.entries(state.handoffs ?? {}))
    rows.push({ at: h.at ?? '', row: [h.to, '交接', `${node} · ${h.from} → ${h.to}`] })
  for (const r of state.revisionHistory ?? [])
    rows.push({
      at: typeof r.at === 'string' ? r.at : '',
      row: ['用户', '返工', String(r.feedback ?? r.reason).slice(0, 1000)],
    })
  return rows
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(-8)
    .map((r) => r.row)
}

export function consultationContext(task: JobRecord, body: { context?: boolean; contextAt?: unknown }) {
  if (body.context !== true) return []
  if (body.contextAt && body.contextAt !== task.updatedAt)
    throw conflict('任务记录已更新，请重新查看后发送。')
  return [task.command.slice(0, 6000), ...(task.collaborationRecords ?? [])]
}

// Reserve a distinct row immediately before dispatch. A crash leaves unknown
// usage, never a free call or permission to repeat a possibly billed request.
export function beginConsultation(
  db: SqlStore,
  taskId: string | null,
  model: string,
  request: string,
  stats: { bytes: number; [field: string]: unknown },
  reserve: (() => void) | undefined = undefined,
  binding:
    | { channelId?: string; profile?: unknown; providerId?: string; modelId?: string }
    | undefined = undefined
) {
  const id = `chat-${request || randomUUID()}`,
    now = new Date().toISOString()
  const agent = consultationAgent(model)
  const snapshot = {
    kind: 'consultation',
    reservedAt: now,
    context: stats,
    ...(binding?.channelId && { channelId: binding.channelId, profile: binding.profile }),
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    if (db.prepare('SELECT 1 FROM core_ledger WHERE invocation_id=?').get(id))
      throw conflict('这条消息已发送，请核对原回复。')
    const issue = budgetIssue(db, undefined, now, agent, undefined)
    if (issue)
      throw conflict(
        issue === 'DAILY_CALL_LIMIT' ? '已达到今日调用上限。' : '无法在今日费用限额内预留咨询费用。'
      )
    db.prepare(`INSERT INTO core_ledger(invocation_id,task_id,agent_id,provider,model,phase,snapshot,updated_at)
      VALUES (?,?,?,?,?,'pending_usage',?,?)`).run(
      id,
      taskId,
      agent,
      binding?.providerId ?? 'discussion',
      binding?.modelId ?? model,
      JSON.stringify(snapshot),
      now
    )
    reserve?.()
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return (
    usage?: TokenCount,
    released = false,
    billed: number | undefined = undefined,
    timing: unknown | undefined = undefined,
    trace?: unknown
  ) => {
    const valid =
      usage &&
      [usage?.input, usage?.output].every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
    const count = (n?: number) => (n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined)
    const receipt =
      usage && valid
        ? {
            input: usage.input,
            output: usage.output,
            cached: count(usage.cached ?? usage.cacheRead),
            thinking: count(usage.thinking),
            reportedTotal: count(usage.reportedTotal),
          }
        : undefined
    const completion = trace instanceof CompletionTrace ? trace.record() : undefined
    const phase = released ? 'released' : valid ? 'usage_recorded' : 'pending_usage'
    const billedMicros = Number.isSafeInteger(billed) && required(billed, 'billed') >= 0 ? billed : undefined
    db.prepare(`UPDATE core_ledger SET input_tokens=?,output_tokens=?,phase=?,snapshot=?,updated_at=?
      WHERE invocation_id=? AND phase='pending_usage'`).run(
      receipt?.input ?? null,
      receipt?.output ?? null,
      phase,
      JSON.stringify({ ...snapshot, usage: receipt, billedMicros, timing, completion }),
      new Date().toISOString(),
      id
    )
  }
}
