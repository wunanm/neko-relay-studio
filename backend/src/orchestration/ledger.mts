import { taskCharge } from '../../../packages/protocol/index.mts'
import type { JobRecord, RecordedCall, SqlStore } from '../contracts.mjs'
import { required as requireField } from '../required.mts'

export { bailianResources } from './drivers/bailian/account.mts'

import { rates as defaultRates } from './drivers/bailian/account.mts'
import { estimate } from './settlement.mts'

const micro = 1_000_000

import { validRates } from './drivers/shared/billingRates.mts'
export { validRates }

export function quote(
  command: string,
  budgets: { maxCost?: { amount?: number; currency?: string }; maxTokens?: number },
  imageCount = 0,
  ceiling = 4096,
  rates = defaultRates
) {
  if (!validRates(rates)) return
  // Reserve for images before launch. Settlement uses the provider's actual prompt tokens.
  const imageAllowance = imageCount * 4096
  const inputLimit = Buffer.byteLength(command, 'utf8') + 256 + imageAllowance
  const available = Math.floor((budgets.maxCost?.amount ?? 0) * micro)
  const outputLimit = Math.min(
    ceiling,
    (budgets.maxTokens ?? ceiling + inputLimit) - inputLimit,
    Math.floor((available - inputLimit * rates.input) / rates.output)
  )
  if (budgets.maxCost?.currency !== 'CNY' || outputLimit < 1) return
  return {
    rates,
    inputLimit,
    outputLimit,
    ...(imageCount && { imageCount, imageAllowance }),
    reservedMicros: Math.ceil(inputLimit * rates.input + outputLimit * rates.output),
  }
}

// Tool calls hold their full quote even when the actual reply is tiny.
// Keep room for follow-up turns without buying unusable fragments.
export function toolQuote(
  command: string,
  budgets: Parameters<typeof quote>[1],
  roundsLeft: number,
  retry = false,
  required = 1,
  rates = defaultRates
) {
  const amount = budgets.maxCost?.amount
  if (!Number.isFinite(amount) || requireField(amount, 'amount') <= 0) return
  const price = (share: number, limit: number) =>
    quote(command, { ...budgets, maxCost: { ...budgets.maxCost, amount: share } }, 0, limit, rates)
  const normal = price(requireField(amount, 'amount') / roundsLeft, retry ? 4096 : 2048)
  if ((normal?.outputLimit ?? 0) >= 512) return normal
  // Borrow from optional future rounds only, preserving current sibling shares.
  const minimum = price(requireField(amount, 'amount') / required, 512)
  if (minimum?.outputLimit === 512) return minimum
}

export function installLedger(db: SqlStore) {
  db.exec(`CREATE TABLE IF NOT EXISTS core_ledger (
    invocation_id TEXT PRIMARY KEY, task_id TEXT REFERENCES core_tasks(id),
    grant_id TEXT, agent_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
    phase TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER,
    reserved_micros INTEGER, estimate_micros INTEGER, receipt TEXT, snapshot TEXT NOT NULL, updated_at TEXT NOT NULL,
    CHECK(task_id IS NOT NULL OR (json_extract(snapshot,'$.kind') IS 'consultation' AND json_type(snapshot,'$.channelId') IS 'text'))
  );
  CREATE TABLE IF NOT EXISTS core_receipts (key TEXT PRIMARY KEY, invocation_id TEXT NOT NULL, body TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS ledger_by_task ON core_ledger(task_id);
  CREATE INDEX IF NOT EXISTS ledger_by_phase_date ON core_ledger(phase,updated_at);
  CREATE INDEX IF NOT EXISTS ledger_by_provider_receipt ON core_ledger(provider,receipt);`)
}

// The task, idempotent command and per-invocation journal share the SQLite transaction.
// A cumulative CLI receipt can cover several interrupted turns. Keep the group
// separate from per-call billing and subtract any later manual reconciliation.
export function sessionRemainders(
  calls: readonly Pick<RecordedCall, 'native' | 'usage' | 'id' | 'providerCallState'>[]
) {
  const groups = new Map<string, { input: number; output: number; missing: number }>(),
    result = new Map<string, { input: number; output: number; turns: number }>()
  for (const c of calls) {
    const n = c.native
    if (!n?.threadId || !n.key || c.providerCallState === 'definitely_not_executed') continue
    const id = JSON.stringify([n.key, n.threadId])
    let group = groups.get(id)
    if (!group) {
      group = { input: 0, output: 0, missing: 0 }
      groups.set(id, group)
    }
    if (c.usage) {
      group.input += c.usage.input
      group.output += c.usage.output
    } else group.missing++
    const total = n.totals
    if (!total || !n.checkpointId || !group.missing) continue
    const input = total.input - group.input,
      output = total.output - group.output
    if (![input, output].every((v) => Number.isSafeInteger(v) && v >= 0) || (!input && !output)) continue
    result.set(c.id, { input, output, turns: group.missing })
    Object.assign(group, { input: total.input, output: total.output, missing: 0 })
  }
  return result
}
// Called under the same SQLite write transaction which persists the new hold.
// Combine by invocation ID so calls reserved earlier in this same wave count
// even when recordUsage hasn't flushed them yet.
export function taskCommitment(db: SqlStore, task: JobRecord) {
  if (!db.isTransaction) throw Error('费用预留需要写事务')
  const amounts = new Map<string, number>()
  const rows = db
    .prepare(`SELECT invocation_id,phase,reserved_micros,estimate_micros,
    json_extract(snapshot,'$.kind') AS kind, json_extract(snapshot,'$.billedMicros') AS billed
    FROM core_ledger WHERE task_id=?`)
    .all(task.id)
  for (const item of rows) {
    const row = item as {
      invocation_id: string
      kind: string | null
      phase: string
      reserved_micros: number | null
      estimate_micros: number | null
      billed: number | null
    }
    const n = taskCharge(row, row.reserved_micros, row.estimate_micros, row.billed)?.amount ?? 0
    if (!Number.isFinite(n) || n < 0) return Infinity
    amounts.set(row.invocation_id, Math.ceil(n))
  }
  for (const call of task.orchestration.invocations) {
    if (
      amounts.has(call.id) ||
      call.kind === 'consultation' ||
      call.providerCallState === 'definitely_not_executed'
    )
      continue
    amounts.set(
      call.id,
      Math.ceil(Math.max(call.quote?.reservedMicros ?? 0, call.billedMicros ?? 0, estimate(call) ?? 0))
    )
  }
  let total = 0
  for (const n of amounts.values()) total += n
  return Number.isSafeInteger(total) ? total : Infinity
}

export function recordUsage(db: SqlStore, task: JobRecord) {
  const groups = sessionRemainders(task.orchestration.invocations)
  for (const call of task.orchestration.invocations) {
    const usage = call.usage
    const holds = (task.orchestration.reservations ?? []).filter(
      (r: { invocationId: string }) => r.invocationId === call.id
    )
    const unresolved = holds.some((r: { status: string }) => r.status === 'unresolved')
    const pending = holds.some((r: { status: string }) =>
      ['pending_settlement', 'unresolved'].includes(r.status)
    )
    function resolvePhase() {
      return unresolved
        ? 'unresolved'
        : call.status === 'unknown' || (pending && !usage && call.billedMicros == null)
          ? 'pending_usage'
          : pending
            ? call.billedMicros == null
              ? 'pending_bill'
              : 'pending_usage'
            : call.settlements || (call.kind === 'tool' && call.billedMicros === 0)
              ? 'reconciled'
              : usage
                ? 'usage_recorded'
                : 'pending_usage'
    }
    const phase =
      call.providerCallState === 'definitely_not_executed'
        ? 'released'
        : !call.providerCallStartedAt
          ? call.status === 'cancelled'
            ? 'released'
            : 'held'
          : call.status === 'running'
            ? 'started'
            : resolvePhase()
    const snapshot = {
      kind: call.kind,
      ...(call.contextPreset && { preset: call.contextPreset }),
      ...(call.profile && { profile: call.profile }),
      parentId: call.parentId,
      operationId: call.operationId,
      reservedAt: call.reservedAt ?? call.providerCallStartedAt ?? call.startedAt,
      connection: call.connection,
      quote: call.quote,
      billedMicros: call.billedMicros,
      requestId: call.requestId,
      settlements: call.settlements,
      usage,
      sessionRemainder: groups.get(call.id),
      resolveBy: holds.find((r: { status: string }) =>
        ['pending_settlement', 'unresolved'].includes(r.status)
      )?.resolveBy,
    }
    db.prepare(`INSERT INTO core_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(invocation_id) DO UPDATE SET phase=excluded.phase, input_tokens=excluded.input_tokens,
      output_tokens=excluded.output_tokens, estimate_micros=excluded.estimate_micros, receipt=excluded.receipt,
      updated_at=excluded.updated_at, snapshot=excluded.snapshot
      WHERE core_ledger.phase <> excluded.phase OR core_ledger.snapshot <> excluded.snapshot`).run(
      call.id,
      task.id,
      call.grantIds?.[0] ?? null,
      call.agentId,
      call.providerId,
      call.modelId,
      phase,
      usage?.input ?? null,
      usage?.output ?? null,
      call.quote?.reservedMicros ?? null,
      estimate(call),
      call.receipt ?? null,
      JSON.stringify(snapshot),
      task.updatedAt
    )
  }
}

export function readLedger(db: SqlStore, taskId: string) {
  return db
    .prepare('SELECT * FROM core_ledger WHERE task_id=? ORDER BY rowid')
    .all(taskId)
    .map((raw) => {
      const row = raw as {
        snapshot: string
        invocation_id: string
        agent_id: string
        provider: string
        model: string
        phase: string
        input_tokens: number | null
        output_tokens: number | null
        reserved_micros: number | null
        estimate_micros: number | null
        receipt: string | null
        updated_at: string
      }
      const {
        billedMicros,
        requestId,
        settlements,
        resolveBy,
        usage,
        sessionRemainder,
        kind,
        parentId,
        operationId,
      } = JSON.parse(row.snapshot)
      return {
        invocationId: row.invocation_id,
        ...(kind && { kind }),
        ...(parentId && { parentId, operationId }),
        agentId: row.agent_id,
        providerId: row.provider,
        modelId: row.model,
        phase: row.phase,
        sessionRemainder,
        cachedInputTokens: usage?.cached ?? null,
        cacheReadTokens: usage?.cacheRead ?? null,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        reservedCny: row.reserved_micros == null ? null : row.reserved_micros / micro,
        estimatedCny: row.estimate_micros == null ? null : row.estimate_micros / micro,
        billedCny: billedMicros == null ? null : billedMicros / micro,
        receipt: row.receipt,
        requestId,
        settlements,
        resolveBy,
        updatedAt: row.updated_at,
      }
    })
}
