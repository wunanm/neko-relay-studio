import {interruptReceipt} from './cliContract.mjs';
import {checkAcceptance} from './acceptance.mjs';
import { validatePlan } from './planValidator.mjs';
import { confirmStopped } from './recovery.mjs';

function reject(code, detail) {
  throw Object.assign(new Error(code + ': ' + detail), { code });
}

function cancelState(state) {
  // A reservation written just before cancellation has no external effect until the start marker.
  for (const call of state.invocations.filter(c => c.status === 'pending' && !c.providerCallStartedAt)) {
    const now = state.cancellation.requestedAt;
    Object.assign(call,{ status:'cancelled', endedAt:now, providerCallState:'definitely_not_executed', reason:'INTENT_INTERRUPTED' });
    const attempt = state.attempts?.find(a => a.id === call.attemptId);
    if (attempt) Object.assign(attempt,{ status:'cancelled', endedAt:now });
    if (state.nodeStates?.[call.nodeId]) state.nodeStates[call.nodeId].status = 'cancelled';
    for (const item of [...(state.reservations ?? []), ...(state.executionLeases ?? [])]) {
      if (item.invocationId === call.id && item.status === 'held') Object.assign(item,{status:'released',releasedAt:now});
    }
  }
  // An exit can arrive before or after the cancellation transaction. A
  // timeout, an abort request or a missing provider reply alone is not proof.
  for (const call of state.invocations) {
    if (call.status==='unknown' && interruptReceipt(call) && call.cliExitedAt && call.providerCallStartedAt &&
        state.cancellation.invocationIds?.includes(call.id)) {
      confirmStopped(state,call,'cli_exit',call.cliExitedAt,true);
    }
  }
  const active = state.invocations.filter(i => i.providerCallStartedAt != null &&
    ['running', 'cancel_requested', 'unknown'].includes(i.status));
  const cancellation = {
    ...state.cancellation,
    unresolvedInvocationIds: active.map(i => i.id),
    unresolvedAttemptIds: [...new Set(active.map(i => i.attemptId).filter(Boolean))]
  };
  if (!active.length && state.blockedReason==='EXTERNAL_OUTCOME_UNKNOWN') delete state.blockedReason;
  return { ...state, cancellation, status: active.length ? 'cancelling' : 'cancelled' };
}

// Internal transitions only. The caller owns persistence, invocation/lease updates
// and recomputes hashes from the current plan and integrated tree, never the UI.
export function transition(state, event, context = {}) {
  const { status, policy } = state;
  const next = (status, patch) => ({ ...state, ...patch, status });
  const invalid = () => reject('INVALID_TRANSITION', status + ' / ' + event.type);
  if (['completed', 'rejected', 'cancelled', 'failed', 'needs_revision'].includes(status)) invalid();
  if (status === 'cancelling') {
    if (event.type !== 'cancelProgress') invalid();
    return cancelState(state);
  }
  switch (event.type) {
    case 'cancel': {
      const calls = state.invocations.filter(i => ['pending', 'running', 'unknown', 'cancel_requested'].includes(i.status));
      return cancelState({ ...state, cancellation: {
        requestedAt: context.now, requestedBy: context.actor, reason: event.reason,
        invocationIds: calls.map(i => i.id),
        attemptIds: [...new Set(calls.map(i => i.attemptId).filter(Boolean))]
      } });
    }
    case 'pause':
      if (['paused', 'blocked', 'draft', 'testing'].includes(status)) invalid();
      return next('paused', { resumeStatus: status });
    case 'resume':
      if (status !== 'paused') invalid();
      return next(state.resumeStatus, { resumeStatus: undefined });
    case 'plan':
      if (!['draft', 'blocked', 'verifying'].includes(status)) invalid();
      return next('planning', { blockedReason: undefined });
    case 'planReady': {
      if (status !== 'planning') invalid();
      const plan = structuredClone(event.plan);
      const { blocked } = validatePlan(plan, { mode: state.mode, writeScopes: context.writeScopes,
        sharedFiles: state.planning?.native&&state.project?.engineering?state.project.shared?.map(g=>g.file):undefined });
      if (!context.planHash) reject('MISSING_PLAN_HASH', 'planReady');
      const patch = {
        plan, requestedAt: context.now, planVersion: (state.planVersion ?? 0) + 1, planHash: context.planHash,
        nodeStates: Object.fromEntries(plan.nodes.map(n => [n.id, { status: 'pending' }])),
        acceptance: plan.acceptanceCriteria.map(ac => ({ id: ac.id, status: 'pending', evidenceIds: [] }))
      };
      if (blocked) return next('blocked', { ...patch, blockedReason: 'OPEN_QUESTIONS' });
      return next(policy.approval.plan === 'required' ? 'awaiting_approval' : 'queued', patch);
    }
    case 'approval': {
      const plan = status === 'awaiting_approval';
      if (!(plan || status === 'awaiting_merge_approval') || event.gate !== (plan ? 'plan' : 'merge')) invalid();
      const matches = plan
        ? event.planVersion === state.planVersion && event.planHash === state.planHash && event.planHash === context.planHash
        : event.subjectHash === state.subjectHash && event.subjectHash === context.subjectHash;
      if (!matches) reject('ORCHESTRATION_CONFLICT', event.gate);
      const approved = event.decision === 'approve';
      if (!approved && event.decision !== 'reject') invalid();
      const binding = plan ? { planVersion: state.planVersion, planHash: state.planHash } : { subjectHash: state.subjectHash };
      const record = { ...binding, gate: event.gate, status: approved ? 'approved' : 'rejected',
        approvedBy: context.actor, decidedAt: context.now, requestedAt: state.requestedAt, note: event.note };
      const approvals = [...state.approvals, record];
      if (!approved) return plan ? next('cancelled', { approvals }) : next('rejected', { approvals });
      if (context.actor === 'engine' && state.acceptance?.some(r=>r.status==='awaiting_human')) invalid();
      if (context.actor === 'engine' && (plan || !policy.automation?.autoDeliver ||
          (state.project?.suite?.companions && (state.testResult?.coveragePending?.length!==0 || state.testResult?.visual?.status!=='passed')))) invalid();
      if (!plan) checkAcceptance(state, context);
      return next(plan ? 'queued' : 'completed', { approvals });
    }
    case 'start':
      if (status !== 'queued') invalid();
      if (state.planHash !== context.planHash) reject('ORCHESTRATION_CONFLICT', 'plan');
      return next('running');
    case 'verify':
      if (status !== 'running') invalid();
      if (state.plan.nodes.some(n => !['succeeded', 'skipped'].includes(state.nodeStates[n.id].status))) {
        reject('NODES_PENDING', 'verify');
      }
      return next('verifying');
    case 'verified':
      if (status !== 'verifying') invalid();
      checkAcceptance(state, context);
      return next(policy.approval.merge === 'required' ? 'awaiting_merge_approval' : 'completed',
        { subjectHash: context.subjectHash, requestedAt: context.now });
    case 'invalidate':
      if (['queued', 'awaiting_approval'].includes(status)) return next('planning');
      if (status !== 'awaiting_merge_approval') invalid();
      return next('verifying', { subjectHash: undefined });
    case 'requestRevision':
      if (!['running', 'paused', 'verifying'].includes(status)) invalid();
      return next('needs_revision', event.reason ? { failureReason: event.reason } : {});
    case 'fail':
      return next('failed', { failureReason: event.reason });
    default:
      invalid();
  }
}
