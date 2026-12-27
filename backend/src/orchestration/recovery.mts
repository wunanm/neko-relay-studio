import { required } from '../required.mts'
import type { JobState, RecordedCall } from '../contracts.mjs'
// Only an intent abandoned before the start marker can be removed from call accounting.
export const countedCalls = (calls: { reason?: string }[]) =>
  calls.filter((c) => c.reason !== 'INTENT_INTERRUPTED').length

const transient = new Set([
  'NETWORK_UNAVAILABLE',
  'NETWORK_ERROR',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'CONNECTION_FAILED',
])

export const pendingReceipts = (state: JobState) => state.invocations.filter((c) => c.status === 'unknown')

export function checkpoint(state: JobState, phase: string, cause: string, now: string, retryAt?: number) {
  return {
    ...state,
    status: 'reconnecting',
    blockedReason: undefined,
    checkpoint: { phase, cause, at: now, retryAt },
  }
}

// Only transport failures explicitly reported before submission get a bounded automatic retry.
export function connectionFailure(state: JobState, now: string) {
  if (
    state.status === 'blocked' &&
    state.blockedReason === 'NATIVE_SESSION_BUSY' &&
    !pendingReceipts(state).length
  ) {
    const conflict = state.invocations.find(
      (c) =>
        c.reason === 'NATIVE_SESSION_BUSY' &&
        c.providerCallState === 'definitely_not_executed' &&
        state.nodeStates[c.nodeId]?.currentAttemptId === c.attemptId
    )
    if (conflict) return { ...state, checkpoint: { phase: 'running', cause: 'busy', at: now } }
  }
  if (state.status !== 'blocked' || !transient.has(state.blockedReason ?? '')) return state
  const failed = state.invocations.filter(
    (c) =>
      c.providerCallState === 'definitely_not_executed' &&
      transient.has(c.reason ?? '') &&
      state.nodeStates[c.nodeId]?.currentAttemptId === c.attemptId
  )
  if (!failed.length || pendingReceipts(state).length) return state
  const phase = state.plan ? 'running' : 'planning'
  const attempts = Math.max(
    ...failed.map(
      (call) =>
        state.invocations.filter(
          (c) =>
            c.nodeId === call.nodeId && c.repairRound === call.repairRound && transient.has(c.reason ?? '')
        ).length
    )
  )
  const retryAt = Date.parse(now) + (attempts === 1 ? 1500 : 5000)
  const next = checkpoint(state, phase, 'network', now, retryAt)
  if (attempts > 2) return { ...next, status: 'blocked', blockedReason: 'NETWORK_UNAVAILABLE' }
  return next
}

function conflict(message: string): never {
  throw Object.assign(new Error(message), { code: 'ORCHESTRATION_CONFLICT', status: 409 })
}

// Ending execution does not settle a provider charge. Only release the
// execution lease; later receipts still refer to this exact invocation.
export function confirmStopped(
  state: JobState,
  call: RecordedCall,
  actor: string,
  now: string,
  stopping: boolean
) {
  Object.assign(call, { status: 'cancelled', endedAt: now, confirmedStoppedBy: actor })
  const operation = state.operations?.find((op: { id: string }) => op.id === call.id)
  if (operation)
    Object.assign(operation, {
      status: 'cancelled',
      endedAt: now,
      ms: Math.max(0, Date.parse(now) - Date.parse(operation.startedAt)),
    })
  const attempt = state.attempts?.find((a) => a.id === call.attemptId)
  if (attempt) Object.assign(attempt, { status: 'cancelled', endedAt: now })
  for (const lease of state.executionLeases.filter(
    (l: { invocationId: string; status: string }) => l.invocationId === call.id && l.status === 'held'
  )) {
    Object.assign(lease, { status: 'released', releasedAt: now })
  }
  const node = state.nodeStates[call.nodeId]
  if (node && node.currentAttemptId === call.attemptId) {
    node.status = stopping || operation ? 'cancelled' : 'pending'
    node.updatedAt = now
  }
}

// The exact set of unacknowledged calls is bound to the displayed task version.
export function acknowledge(
  state: JobState,
  input: { invocationIds?: unknown; confirmedStopped?: boolean; decision?: unknown },
  actor: string,
  now: string
) {
  const calls = pendingReceipts(state)
  const ids = input.invocationIds
  const stopping = state.status === 'cancelling'
  if (
    !(stopping || (state.status === 'blocked' && state.blockedReason === 'EXTERNAL_OUTCOME_UNKNOWN')) ||
    input.confirmedStopped !== true ||
    input.decision !== (stopping ? 'stop' : 'retry') ||
    !calls.length ||
    !Array.isArray(ids) ||
    calls.length !== ids.length ||
    calls.some((c) => !ids.includes(c.id)) ||
    state.invocations.some((c) => ['running', 'pending', 'cancel_requested'].includes(c.status))
  ) {
    conflict('请刷新任务，核对所有未确认调用是否已停止')
  }
  for (const call of calls) {
    const node = state.nodeStates[call.nodeId]
    if (node?.currentAttemptId !== call.attemptId) conflict('该步骤已更新')
    confirmStopped(state, call, actor, now, stopping)
  }
  if (stopping) return
  state.checkpoint = {
    phase: state.plan ? 'running' : 'planning',
    cause: 'confirmed',
    at: now,
    invocationIds: ids,
  }
}

export function restore(state: JobState, actor: string, now: string) {
  const point = state.checkpoint
  if (!point || pendingReceipts(state).length) conflict('检查点已变化，请刷新任务')
  if (required(point, 'point').cause === 'network' || required(point, 'point').cause === 'busy') {
    for (const call of state.invocations) {
      const node = state.nodeStates[call.nodeId]
      if (
        node?.currentAttemptId === call.attemptId &&
        call.providerCallState === 'definitely_not_executed' &&
        (required(point, 'point').cause === 'busy'
          ? call.reason === 'NATIVE_SESSION_BUSY'
          : transient.has(call.reason ?? ''))
      )
        Object.assign(node, { status: 'pending', updatedAt: now })
    }
  }
  const kept = Object.keys(state.nodeStates).filter((id) => state.nodeStates[id].status === 'succeeded')
  const record = { kind: 'recovery', ...point, resumedAt: now, actor, kept }
  state.decisions.push(record)
  return { ...state, status: required(point, 'point').phase, checkpoint: undefined, blockedReason: undefined }
}
