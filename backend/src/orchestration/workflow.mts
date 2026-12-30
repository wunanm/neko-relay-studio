import { canTransition } from '../../../packages/protocol/index.mts'
import type { JobState } from '../contracts.mjs'
import { required } from '../required.mts'
import { checkAcceptance } from './acceptance.mts'
import { hasProjectDiff } from './candidateFailure.mts'
import { interruptReceipt } from './drivers/cliContract.mts'
import { validatePlan } from './planValidator.mts'
import { confirmStopped } from './recovery.mts'

function reject(code: string, detail?: string): never {
  throw Object.assign(new Error(`${code}: ${detail}`), { code })
}

function cancelState(state: JobState) {
  // A reservation written just before cancellation has no external effect until the start marker.
  for (const call of state.invocations.filter((c) => c.status === 'pending' && !c.providerCallStartedAt)) {
    const now = required(state.cancellation, 'state.cancellation').requestedAt
    Object.assign(call, {
      status: 'cancelled',
      endedAt: now,
      providerCallState: 'definitely_not_executed',
      reason: 'INTENT_INTERRUPTED',
    })
    const attempt = state.attempts?.find((a) => a.id === call.attemptId)
    if (attempt) Object.assign(attempt, { status: 'cancelled', endedAt: now })
    if (state.nodeStates?.[call.nodeId]) state.nodeStates[call.nodeId].status = 'cancelled'
    for (const item of [...(state.reservations ?? []), ...(state.executionLeases ?? [])]) {
      if (item.invocationId === call.id && item.status === 'held')
        Object.assign(item, { status: 'released', releasedAt: now })
    }
  }
  // An exit can arrive before or after the cancellation transaction. A
  // timeout, an abort request or a missing provider reply alone is not proof.
  for (const call of state.invocations) {
    if (
      call.status === 'unknown' &&
      interruptReceipt(call) &&
      call.cliExitedAt &&
      call.providerCallStartedAt &&
      required(state.cancellation, 'state.cancellation').invocationIds?.includes(call.id)
    ) {
      confirmStopped(state, call, 'cli_exit', call.cliExitedAt, true)
    }
  }
  const active = state.invocations.filter(
    (i) => i.providerCallStartedAt != null && ['running', 'cancel_requested', 'unknown'].includes(i.status)
  )
  const cancellation = {
    ...state.cancellation,
    unresolvedInvocationIds: active.map((i) => i.id),
    unresolvedAttemptIds: [...new Set(active.map((i) => i.attemptId).filter(Boolean))],
  }
  if (!active.length && state.blockedReason === 'EXTERNAL_OUTCOME_UNKNOWN') delete state.blockedReason
  return { ...state, cancellation, status: active.length ? 'cancelling' : 'cancelled' }
}

// Internal transitions only. The caller owns persistence, invocation/lease updates
// and recomputes hashes from the current plan and integrated tree, never the UI.
export function transition(
  state: JobState,
  event: {
    type: string
    plan?: import('../contracts.mjs').PlanState
    gate?: string
    planHash?: string
    planVersion?: number
    decision?: string
    reason?: string
    subjectHash?: string
    choices?: string[]
    note?: string
    [field: string]: unknown
  },
  context: {
    writeScopes?: string[]
    planHash?: string
    acceptanceDefHash?: string
    now?: string | number
    subjectHash?: string
    actor?: string
  } = {}
): JobState {
  const { status, policy } = state
  const next = (status: string, patch?: object) => ({ ...state, ...patch, status })
  const unchanged = () =>
    state.planning?.conversationExecution && state.project && !hasProjectDiff(state.project, state.documents)
  const invalid = () => reject('INVALID_TRANSITION', `${status} / ${event.type}`)
  if (!canTransition(status, event.type)) invalid()
  if (status === 'cancelling') {
    return cancelState(state)
  }
  function planReady() {
    const plan = structuredClone(required(event.plan, '计划'))
    function resolveBlocked() {
      return {
        mode: state.mode,
        writeScopes: context.writeScopes,
        sharedFiles:
          state.planning?.native && state.project?.engineering
            ? state.project.shared?.map((g) => g.file)
            : undefined,
      }
    }
    const { blocked } = validatePlan(plan, resolveBlocked())
    if (!context.planHash) reject('MISSING_PLAN_HASH', 'planReady')
    const patch = {
      plan,
      requestedAt: context.now as string | undefined,
      planVersion: (state.planVersion ?? 0) + 1,
      planHash: context.planHash,
      nodeStates: Object.fromEntries(
        plan.nodes.map((n: { id: string }) => [
          n.id,
          { status: 'pending', ...(state.decisionTier && { repairStage: 'none' }) },
        ])
      ),
      acceptance: plan.acceptanceCriteria.map((ac: { id: string }) => ({
        id: ac.id,
        status: 'pending',
        evidenceIds: [],
      })),
    }
    if (blocked) return next('blocked', { ...patch, blockedReason: 'OPEN_QUESTIONS' })
    return next(policy.approval.plan === 'required' ? 'awaiting_approval' : 'queued', patch)
  }
  function approveTransition() {
    const plan = status === 'awaiting_approval'
    function matchesPlanStatusAwaiting() {
      return !(plan || status === 'awaiting_merge_approval') || event.gate !== (plan ? 'plan' : 'merge')
    }
    if (matchesPlanStatusAwaiting()) invalid()
    function resolveMatches() {
      return plan
        ? event.planVersion === state.planVersion &&
            event.planHash === state.planHash &&
            event.planHash === context.planHash
        : event.subjectHash === state.subjectHash && event.subjectHash === context.subjectHash
    }
    const matches = resolveMatches()
    if (!matches) reject('ORCHESTRATION_CONFLICT', event.gate)
    const approved = event.decision === 'approve'
    if (!approved && event.decision !== 'reject') invalid()
    const binding = plan
      ? { planVersion: state.planVersion, planHash: state.planHash }
      : { subjectHash: state.subjectHash }
    const record = {
      ...binding,
      gate: event.gate,
      status: approved ? 'approved' : 'rejected',
      approvedBy: context.actor,
      decidedAt: context.now,
      requestedAt: state.requestedAt,
      // The first desktop response and a persisted idempotent replay must
      // expose exactly the same optional fields.
      ...(event.note !== undefined && { note: event.note }),
    }
    const approvals = [...state.approvals, record]
    function resolvePlanNextCancelled() {
      return plan ? next('cancelled', { approvals }) : next('rejected', { approvals })
    }
    if (!approved) return resolvePlanNextCancelled()
    if (context.actor === 'engine' && state.acceptance?.some((r) => r.status === 'awaiting_human')) invalid()
    function matchesContextActorEngine() {
      return (
        context.actor === 'engine' &&
        (plan ||
          !policy.automation?.autoDeliver ||
          (state.project?.suite?.companions &&
            (state.testResult?.coveragePending?.length !== 0 ||
              state.testResult?.visual?.status !== 'passed')))
      )
    }
    if (matchesContextActorEngine()) invalid()
    if (!plan && unchanged()) reject('GATE_PENDING', '未检测到项目文件改动')
    if (!plan) checkAcceptance(state, context)
    return next(plan ? 'queued' : 'completed', { approvals })
  }
  switch (event.type) {
    case 'cancel': {
      const calls = state.invocations.filter((i) =>
        ['pending', 'running', 'unknown', 'cancel_requested'].includes(i.status)
      )
      return cancelState({
        ...state,
        cancellation: {
          requestedAt: context.now as string | undefined,
          requestedBy: context.actor,
          reason: event.reason,
          invocationIds: calls.map((i) => i.id),
          attemptIds: [...new Set(calls.map((i) => i.attemptId).filter(Boolean))],
        },
      })
    }
    case 'pause':
      return next('paused', { resumeStatus: status })
    case 'resume':
      return next(required(state.resumeStatus, '恢复状态'), { resumeStatus: undefined })
    case 'plan':
      return next('planning', { blockedReason: undefined })
    case 'planReady': {
      return planReady()
    }
    case 'approval': {
      return approveTransition()
    }
    case 'start':
      if (state.planHash !== context.planHash) reject('ORCHESTRATION_CONFLICT', 'plan')
      return next('running')
    case 'verify':
      if (state.plan.nodes.some((n) => !['succeeded', 'skipped'].includes(state.nodeStates[n.id].status))) {
        reject('NODES_PENDING', 'verify')
      }
      return next('verifying')
    case 'verified':
      // Integration can cancel out individual edits. Recheck the actual
      // delivery here and again on merge for tasks persisted by older builds.
      if (unchanged()) return next('needs_revision', { failureReason: 'DRAFT_CHECK_FAILED' })
      checkAcceptance(state, context)
      if (
        state.launch?.startedAt &&
        !state.project &&
        // verifyDelivery checks the independent verdict against this exact result and its authors.
        (state.verificationTier !== 'V2' || state.workflow === 'independent_review') &&
        state.planVersion === 1 &&
        !state.replans?.length &&
        state.approvals.some(
          (a) => a.gate === 'plan' && a.approvedBy === 'desktop-launch' && a.planHash === state.planHash
        )
      ) {
        return next('completed', {
          subjectHash: context.subjectHash,
          acceptance: state.acceptance.map((a) =>
            a.status === 'awaiting_human' ? { ...a, status: 'received' } : a
          ),
        })
      }
      return next(policy.approval.merge === 'required' ? 'awaiting_merge_approval' : 'completed', {
        subjectHash: context.subjectHash,
        requestedAt: context.now as string | undefined,
      })
    case 'invalidate':
      if (['queued', 'awaiting_approval'].includes(status)) return next('planning')
      return next('verifying', { subjectHash: undefined })
    case 'requestRevision':
      return next('needs_revision', event.reason ? { failureReason: event.reason } : {})
    case 'fail':
      return next('failed', { failureReason: event.reason })
    default:
      return invalid()
  }
}
