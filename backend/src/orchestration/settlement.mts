import { required } from '../required.mts'
import type { JobState, RecordedCall } from '../contracts.mjs'
import type { SqlStore } from '../contracts.mjs'
import { createHash } from 'node:crypto'
import { transition } from './workflow.mts'
import { confirmStopped } from './recovery.mts'

const DAY = 86_400_000
const pending = (r: { status: string }) => ['pending_settlement', 'unresolved'].includes(r.status)
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const validUsage = (u: RecordedCall['usage']): u is NonNullable<RecordedCall['usage']> =>
  !!u && integer(u.input) && integer(u.output) && Number.isSafeInteger(u.input + u.output)
const monetary = (r: { unit: string }) => r.unit === 'CNY' || r.unit === 'unknown_cost'
export const receiptId = (value: unknown) =>
  typeof value === 'string' && /^[\w.:/-]{1,160}$/.test(value) ? value : undefined

function error(code: string, message: string, status = 409): never {
  throw Object.assign(Error(message), { code, status })
}

export function estimate(call: Pick<RecordedCall, 'usage' | 'quote'>) {
  const { usage, quote } = call
  return usage && quote ? usage.input * quote.rates.input + usage.output * quote.rates.output : null
}

// Until the invoice is known the higher of the reservation and observed usage stays committed.
export function committedMicros(
  call: Pick<RecordedCall, 'usage' | 'quote' | 'providerCallState' | 'billedMicros'>
) {
  if (call.providerCallState === 'definitely_not_executed') return 0
  return call.billedMicros ?? Math.max(call.quote?.reservedMicros ?? 0, estimate(call) ?? 0)
}

function applyHolds(state: JobState, call: RecordedCall, now: string) {
  const released = call.providerCallState === 'definitely_not_executed'
  for (const r of state.reservations.filter((r) => r.invocationId === call.id)) {
    const cost = monetary(r)
    const amount = cost
      ? call.billedMicros == null
        ? null
        : call.billedMicros / 1e6
      : r.unit === 'calls'
        ? 1
        : call.usage
          ? call.usage.input + call.usage.output
          : null
    if (['settled', 'released'].includes(r.status)) {
      if (
        r.status === 'settled' &&
        amount != null &&
        (r.adjustments?.at(-1)?.amount ?? r.actualAmount) !== amount
      ) {
        r.adjustments ??= []
        r.adjustments.push({
          at: now,
          amount,
          reference: required(required(call.settlements, 'call.settlements').at(-1), 'at').reference,
        })
      }
      continue
    }
    function applyAmountCallStatus() {
      Object.assign(r, {
        status: 'settled',
        actualAmount: amount,
        actualUnit: cost ? 'CNY' : r.unit === 'calls' ? 'calls' : 'tokens',
        settledAt: now,
      })
      if (cost && call.billedMicros != null && call.quote && call.billedMicros > call.quote.reservedMicros)
        r.overage = (call.billedMicros - call.quote.reservedMicros) / 1e6
    }
    if (released) Object.assign(r, { status: 'released', releasedAt: now })
    else if (amount != null && call.status !== 'unknown') {
      applyAmountCallStatus()
    } else if (!pending(r)) r.status = 'pending_settlement'
    if (pending(r)) r.resolveBy ??= new Date(Date.parse(now) + DAY).toISOString()
  }
}

export function recordResult(
  state: JobState,
  call: RecordedCall,
  result: Pick<RecordedCall, 'usage' | 'receipt' | 'billedMicros'> | undefined,
  now: string
) {
  const usage = result?.usage
  if (validUsage(usage)) {
    call.usage = { input: usage.input, output: usage.output }
    if (integer(usage.cached) && usage.cached <= usage.input) call.usage.cached = usage.cached
    if (integer(usage.cacheRead)) call.usage.cacheRead = usage.cacheRead
  }
  if (result && receiptId(result.receipt)) call.receipt = result.receipt
  if (
    integer(result?.billedMicros) &&
    call.receipt &&
    state.reservations.some((r) => r.invocationId === call.id && monetary(r))
  ) {
    call.billedMicros = result.billedMicros
    call.settlements = [
      { reference: call.receipt, source: 'provider', at: now, billedMicros: call.billedMicros },
    ]
  }
  applyHolds(state, call, now)
}

// Older task snapshots predate resolveBy. Age them from the call, never from the last UI refresh.
export function ageHolds(state: JobState, now: string) {
  let changed = false
  for (const r of state.reservations ?? []) {
    if (r.status !== 'pending_settlement') continue
    const call = state.invocations.find((c) => c.id === r.invocationId)
    const deadline =
      r.resolveBy ?? new Date(Date.parse(call?.endedAt ?? call?.startedAt ?? now) + DAY).toISOString()
    if (deadline <= now) {
      Object.assign(r, { status: 'unresolved', resolveBy: deadline })
      changed = true
    }
  }
  return changed
}

function parseAmount(value: unknown) {
  if (value == null) return
  if (!['string', 'number'].includes(typeof value) || !/^(0|[1-9]\d{0,8})(\.\d{1,6})?$/.test(String(value)))
    error('INVALID_RECEIPT', '金额请填写非负人民币数，最多六位小数。', 400)
  return Math.round(Number(value) * 1e6)
}

// Never import output or initiate retries here. An invoice proves spend, not a passing deliverable.
export function reconcile(
  state: JobState,
  input: {
    invocationId: string
    reference: string
    outcome: string
    usage?: RecordedCall['usage']
    billedCny?: unknown
    confirmed?: boolean
    adjustment?: boolean
  },
  db: SqlStore,
  now: string,
  source = 'manual'
) {
  const found = state.invocations.find((c) => c.id === input.invocationId)
  if (!found?.providerCallStartedAt || ['pending', 'running', 'cancel_requested'].includes(found.status)) {
    error('INVALID_TRANSITION', '该调用尚未结束或不存在。')
  }
  const call = found
  const reference = receiptId(input.reference)
  const { outcome, usage } = input
  const amount = parseAmount(input.billedCny)
  const empty = outcome === 'not_executed'
  const holds = state.reservations.filter((r) => r.invocationId === call.id)
  function matchesReferenceSourceManual() {
    return (
      !reference ||
      (source === 'manual' && input.confirmed !== true) ||
      (usage != null && !validUsage(usage)) ||
      (amount != null && !holds.some(monetary)) ||
      (empty ? usage != null || amount != null : outcome !== 'executed' || (!usage && amount == null))
    )
  }
  if (!reference || matchesReferenceSourceManual()) {
    error('INVALID_RECEIPT', '请提供已核实的逐笔凭据、调用结果和实际用量或金额。', 400)
  }
  const entry = {
    reference,
    outcome,
    source,
    billedMicros: amount,
    usage: usage ? { input: usage.input, output: usage.output } : undefined,
  }
  const key = createHash('sha256')
    .update(JSON.stringify([call.providerId, call.connection?.accountKey ?? call.agentId, reference]))
    .digest('hex')
  const prior = db.prepare('SELECT * FROM core_receipts WHERE key=?').get(key)
  if (prior) {
    if (prior.invocation_id === call.id && prior.body === JSON.stringify(entry)) return
    error('RECEIPT_CONFLICT', '该凭据已用于另一笔记录或内容有变化。')
  }
  const bound = db
    .prepare(`SELECT 1 FROM core_ledger WHERE provider=? AND invocation_id<>?
    AND (receipt=? OR json_extract(snapshot,'$.requestId')=?)
    AND COALESCE(json_extract(snapshot,'$.connection.accountKey'),agent_id)=?`)
    .get(call.providerId, call.id, reference, reference, call.connection?.accountKey ?? call.agentId)
  if (bound) error('RECEIPT_CONFLICT', '该供应商凭据属于另一次调用。')
  const correction =
    (usage && call.usage && (usage.input !== call.usage.input || usage.output !== call.usage.output)) ||
    (amount != null && call.billedMicros != null && amount !== call.billedMicros)
  function matchesCallProviderCallStateDefinitely() {
    return (
      call.providerCallState === 'definitely_not_executed' ||
      (empty && (call.providerCallState === 'executed' || call.usage || call.billedMicros != null)) ||
      (correction && input.adjustment !== true) ||
      (!correction &&
        !empty &&
        (!usage || call.usage) &&
        (amount == null || call.billedMicros != null) &&
        call.providerCallState === 'executed')
    )
  }
  if (matchesCallProviderCallStateDefinitely()) {
    error('RESERVATION_ALREADY_TERMINAL', '已有结算记录。更正需要新的凭据和明确确认。')
  }
  db.prepare('INSERT INTO core_receipts VALUES (?,?,?)').run(key, call.id, JSON.stringify(entry))
  call.settlements ??= []
  call.settlements.push({
    ...entry,
    at: now,
    ...(correction && { adjustment: true, previousUsage: call.usage, previousMicros: call.billedMicros }),
  })
  if (entry.usage) {
    const changed = call.usage?.input !== entry.usage.input
    call.usage = { ...call.usage, ...entry.usage }
    if (changed) {
      delete call.usage.cached
      delete call.usage.cacheRead
    }
  }
  if (amount != null) call.billedMicros = amount
  call.providerCallState = empty ? 'definitely_not_executed' : 'executed'
  const unknown = call.status === 'unknown'
  if (unknown) confirmStopped(state, call, source, now, state.status === 'cancelling')
  applyHolds(state, call, now)
  if (state.status === 'cancelling') return transition(state, { type: 'cancelProgress' })
  if (
    unknown &&
    !state.invocations.some((c) => c.status === 'unknown') &&
    state.blockedReason === 'EXTERNAL_OUTCOME_UNKNOWN'
  ) {
    state.checkpoint = { cause: 'confirmed', phase: state.plan ? 'running' : 'planning', at: now }
    state.blockedReason = 'RECEIPT_CONFIRMED'
  }
  return state
}
