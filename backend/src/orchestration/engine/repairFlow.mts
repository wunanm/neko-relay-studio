import type { JobRecord, JobState, StepSpec } from '../../contracts.mjs'
import { required } from '../../required.mts'
import { checkedCandidateFailure, repairFiles } from '../candidateFailure.mts'
import { interruptReceipt } from '../drivers/cliContract.mts'
import { advance, recordOutput } from '../graph.mts'
import { integrate } from '../merge.mts'
import { escalateTriage, finishPlan, plannerNode } from '../planner.mts'
import { countedCalls } from '../recovery.mts'
import { escalateRecovery, logRevision, repair as repairApproved } from '../repair.mts'
import { finishRecovery } from '../replan.mts'
import { handoff } from '../scheduler.mts'
import { recordResult } from '../settlement.mts'
import { reuseIntegration } from '../staticWeb.mts'
import { finishComparison, visualNode } from '../visualComparison.mts'
import { transition } from '../workflow.mts'
import { previousFeedback } from './promptBuilder.mts'
import { recordReview } from './review.mts'
import type { Services } from './services.mjs'

export function createRepairFlow({
  withProfiles,
  agents,
  hash,
}: Services<'withProfiles' | 'agents' | 'hash'>) {
  const repair = (state: JobState, reason: string, ids: string[], feedback: string, now: string) =>
    repairApproved(state, reason, ids, feedback, now, () => withProfiles(agents))
  function settle(
    task: JobRecord,
    now: string,
    id: string,
    result: import('../../contracts.mjs').TurnResult,
    planningPool?: import('../../contracts.mjs').RuntimeMember[],
    reviewProbe?: Awaited<ReturnType<typeof import('../isolatedJs.mts').reproduceReview>>
  ) {
    const state = task.orchestration
    const running = state.invocations.find((i) => i.id === id)
    if (running?.status !== 'running') return
    const call = running
    if (state.localReceipts) delete state.localReceipts[id]
    const attempt = required(
      state.attempts.find((a) => a.id === call.attemptId),
      'attempt'
    )
    const planning = ['planner', 'plan_repair'].includes(call.kind)
    function resolveNode2(): StepSpec | undefined {
      return planning
        ? plannerNode
        : call.kind === 'visual_review'
          ? visualNode(state)
          : state.plan.nodes.find((n) => n.id === call.nodeId)
    }
    const node = required(resolveNode2(), '执行步骤')
    const racing = Boolean(node.competition)
    const lost =
      node.competition?.policy === 'first_success' && state.firstCandidate && state.firstCandidate !== node.id
    const cancelled = state.status === 'cancelling'
    function planningFailure() {
      if (!planning) return
      const reason = result?.reason ?? 'PLANNING_FAILED'
      call.reason = reason
      if (state.recoveryPlan)
        return { ...state, status: 'blocked', blockedReason: reason, recoveryPlan: undefined }
      if (state.decisionTier !== 'L1') return
      const stopped =
        cancelled ||
        state.status !== 'planning' ||
        ['CANCELLED', 'EXECUTION_INTERRUPTED', 'USER_ABORTED', 'CONNECTION_CHANGED'].includes(reason)
      if (
        stopped ||
        state.invocations.some((c) => c.status === 'unknown' || c.providerCallState === 'unknown') ||
        countedCalls(state.invocations) >= state.policy.budgets.maxCalls
      )
        return { ...state, status: 'blocked', blockedReason: reason }
      return escalateTriage(state)
    }
    function canEscalateHandoff() {
      return (
        call.kind === 'execution' &&
        state.nodeStates[node.id].repairStage === 'R2_HANDOFF' &&
        (state.decisionTier === 'L0' || state.decisionTier === 'L1') &&
        ['QUOTA_EXHAUSTED', 'NEKO_QUOTA_EXHAUSTED', 'TIMEOUT', 'RATE_LIMITED', 'HTTP_429', '429'].includes(
          call.reason ?? ''
        )
      )
    }
    const switchMember = () =>
      handoff(
        state,
        node,
        call.agentId,
        call.reason ?? 'AGENT_FAILED',
        withProfiles(planningPool ?? agents),
        now,
        call
      )
    function handleNotStarted() {
      const status = cancelled ? 'cancelled' : 'failed'
      Object.assign(call, { status, endedAt: now, providerCallState: 'definitely_not_executed' })
      Object.assign(attempt, { status, endedAt: now })
      state.nodeStates[call.nodeId].status = cancelled ? 'cancelled' : 'blocked'
      for (const hold of [...state.reservations, ...state.executionLeases]) {
        if (hold.invocationId !== call.id) continue
        Object.assign(hold, { status: 'released', releasedAt: now })
      }
      if (cancelled) return transition(state, { type: 'cancelProgress' })
      state.nodeStates[call.nodeId].status = 'failed'
      call.reason = result.reason
      const fallback = planningFailure()
      if (fallback) return fallback
      if (call.kind === 'visual_review') {
        finishComparison(state, call, null)
        return state
      }
      if (switchMember()) return state
      if (planning) return { ...state, status: 'blocked', blockedReason: result.reason || 'PLANNING_FAILED' }
      if (!racing && !canEscalateHandoff()) state.blockedReason ??= result.reason || 'AGENT_FAILED'
      return state
    }
    if (result?.status === 'not_started') {
      return handleNotStarted()
    }
    function handleUnknown() {
      call.status = 'unknown'
      if (interruptReceipt(call, result.reason) && result.cliExited === true) call.cliExitedAt = now
      if (
        [
          'AGY_NO_RESULT',
          'AGY_PROCESS_EXIT',
          'AGY_UNCONFIRMED',
          'AGY_INVALID_RESULT',
          'AGY_INTERRUPTED',
          'CLI_INTERRUPTED',
          'CLI_UNCONFIRMED',
          'CLI_INVALID_RESULT',
          'TRIAGE_RECEIPT_TIMEOUT',
        ].includes(result.reason ?? '')
      )
        call.reason = result.reason
      attempt.status = 'unknown'
      state.nodeStates[call.nodeId].status = 'blocked'
      recordResult(state, call, result, now)
      state.blockedReason = 'EXTERNAL_OUTCOME_UNKNOWN'
      if ((planning || state.status === 'paused') && !cancelled) state.status = 'blocked'
      return cancelled ? transition(state, { type: 'cancelProgress' }) : state
    }
    // A transport timeout after submission is unresolved even if a driver
    // uses 'failed'. Only an explicit pre-submission refusal can be retried.
    const ambiguousTimeout =
      state.decisionTier &&
      result?.status === 'failed' &&
      ['TIMEOUT', 'ETIMEDOUT'].includes(result.reason ?? '') &&
      !result.usage &&
      !result.receipt
    if (result?.status === 'unknown' || ambiguousTimeout) {
      return handleUnknown()
    }
    const valid =
      result?.status === 'succeeded' && typeof result.summary === 'string' && result.summary.trim()
    function resolveStatus() {
      return cancelled || lost ? 'cancelled' : valid ? 'succeeded' : 'failed'
    }
    const status = resolveStatus()
    Object.assign(call, { status, endedAt: now, providerCallState: 'executed', cost: null })
    Object.assign(attempt, { status, endedAt: now })
    Object.assign(state.nodeStates[call.nodeId], { status, updatedAt: now })
    Object.assign(
      required(
        state.executionLeases.find((l) => l.invocationId === id),
        'executionLease'
      ),
      { status: 'released', releasedAt: now }
    )
    recordResult(state, call, result, now)
    if (cancelled) return transition(state, { type: 'cancelProgress' })
    if (call.kind === 'visual_review') {
      finishComparison(state, call, valid ? result.summary : null)
      return state
    }
    if (!valid) {
      const fallback = planningFailure()
      if (fallback) return fallback
    }
    // Only explicit refusals are safe after a provider was contacted. Unknown outcomes stop above.
    function handleRefusal() {
      if (
        !valid &&
        !lost &&
        result?.status === 'failed' &&
        (['NEKO_QUOTA_EXHAUSTED', 'NEKO_LOGIN_REQUIRED', 'QUOTA_EXHAUSTED'].includes(result.reason ?? '') ||
          (!!state.decisionTier && ['429', 'HTTP_429', 'RATE_LIMITED'].includes(result.reason ?? '')))
      ) {
        call.reason = result.reason
        if (switchMember()) return state
        if (state.selection.autoHandoff && !racing && !planning && !canEscalateHandoff())
          state.blockedReason ??= call.reason
      }
    }
    const handleRefusalResult = handleRefusal()
    if (handleRefusalResult) return handleRefusalResult

    function applyPlanning() {
      if (!valid) return { ...state, status: 'blocked', blockedReason: result?.reason ?? 'PLANNING_FAILED' }
      if (state.recoveryPlan)
        return finishRecovery(
          state,
          call,
          required(result.summary, 'summary'),
          withProfiles(planningPool ?? agents),
          hash,
          now
        )
      return finishPlan(
        task,
        call,
        required(result.summary, 'summary'),
        withProfiles(planningPool ?? agents),
        hash,
        now
      )
    }
    if (planning) {
      return applyPlanning()
    }
    function applyDraftResult() {
      if (result?.toolEvent) call.tool = result.toolEvent
      if (valid && result.history && call.effectivePermissions.exec === 'native') {
        state.functionHistory ??= {}
        state.functionHistory[node.id] = {
          key: required(call.native, 'call.native').key,
          messages: result.history,
        }
      }
      if (valid && result.draft) {
        state.workspaces ??= {}
        state.workspaces[node.id] = result.draft
        const prior = state.nodeStates[node.id]
        state.nodeStates[node.id] = {
          status: 'pending',
          updatedAt: now,
          repairRound: call.repairRound,
          repairStage: prior.repairStage,
          inPlaceRepairs: prior.inPlaceRepairs,
        }
        return state
      }
      if (valid && state.workspaces) delete state.workspaces[node.id]
      if (result?.targetChecks) attempt.targetChecks = result.targetChecks
      if (result?.checks) attempt.checks = result.checks
      if (result?.files) attempt.files = result.files
      if (lost) return state
    }
    const applyDraftResultResult = applyDraftResult()
    if (applyDraftResultResult) return applyDraftResultResult

    function applyValid() {
      call.reason = result?.reason ?? 'AGENT_FAILED'
      if (call.reason === 'WORKER_REQUESTED_HOLD' || call.reason === 'UNCHANGED_SUBMISSION') {
        state.nodeStates[node.id].status = 'blocked'
        state.blockedReason ??= call.reason
        return state
      }
      if (
        call.reason === 'WRITE_OUT_OF_SCOPE' &&
        result?.proposal &&
        state.planning?.discovery &&
        call.tool?.name === 'propose'
      ) {
        const record = {
          ...result.proposal,
          callId: call.id,
          nodeId: node.id,
          planHash: state.planHash,
          attemptId: call.attemptId,
        }
        call.tool.proposalHash = hash(record)
        state.scopeDrafts ??= {}
        state.scopeDrafts[call.id] = record
        state.blockedReason ??= 'SCOPE_REVIEW'
        return state
      }
      if (
        call.reason === 'WRITE_OUT_OF_SCOPE' &&
        call.native?.scopeReview?.length &&
        state.plan.strategy === 'team' &&
        state.planning?.native
      ) {
        state.blockedReason ??= 'SCOPE_REVIEW'
        return state
      }
      if (
        (state.policy.automation || state.project?.engineering) &&
        checkedCandidateFailure(call.reason) &&
        result.files
      ) {
        state.outputs = { ...state.outputs, [node.id]: { files: result.files } }
      }
      // Retry only a settled, unusable file response. Never replay an unknown
      // provider outcome or spend a call reserved for a pending step or vision.
      const left = state.policy.budgets.maxCalls - countedCalls(state.invocations)
      const needed =
        Object.values<{ status: string }>(state.nodeStates).filter((n) => n.status === 'pending').length +
        1 +
        Number(!!state.planning?.visual)
      if (
        !racing &&
        !state.decisionTier &&
        state.mode === 'smart' &&
        node.writeScope.length &&
        state.project &&
        (state.project.engineering || (state.policy.automation?.maxReworks ?? 0) > 0) &&
        state.policy.automation?.maxReworks !== 0 &&
        result.status === 'failed' &&
        ['INVALID_FILE_BLOCKS', 'OUTPUT_LIMIT', 'TOOL_LIMIT'].includes(call.reason) &&
        !call.retryReason &&
        left >= needed &&
        !state.blockedReason
      ) {
        logRevision(state, 'retry', call.reason, [node.id], '只重试未交付的步骤，保留其他成员的成果。', now)
        state.nodeStates[node.id] = {
          status: 'pending',
          updatedAt: now,
          repairRound: call.repairRound,
          retryReason: call.reason,
        }
        return state
      }
      if (!racing || state.winner === node.id) state.failureReason = call.reason
      return state
    }
    if (!valid) {
      return applyValid()
    }
    function applyOutput() {
      if (call.kind === 'review') {
        const reason = recordReview(state, call, required(result.summary, 'summary'), now, hash, reviewProbe)
        if (reason === 'REPAIR_REVIEW') {
          state.subjectHash = call.targetHash
          const authors = state.plan.nodes.filter((n) =>
            state.project ? n.writeScope.length : n.role !== 'reviewer'
          )
          return repair(
            state,
            'review',
            authors.map((n) => n.id),
            previousFeedback(state) ?? '',
            now
          )
        }
        if (reason === 'REVIEW_REJECTED') return transition(state, { type: 'requestRevision' })
        if (reason) return transition(state, { type: 'fail', reason })
      } else {
        recordOutput(state, call, result, hash)
      }
      return state
    }
    return applyOutput()
  }

  function recoverWave(state: JobState, now: string) {
    if (
      !state.decisionTier ||
      state.mode !== 'smart' ||
      state.status !== 'running' ||
      state.blockedReason ||
      state.invocations.some((c) =>
        ['running', 'unknown', 'pending', 'cancel_requested'].includes(c.status)
      ) ||
      state.plan.strategy === 'race'
    )
      return
    const failed = state.plan.nodes.filter((n) => state.nodeStates[n.id].status === 'failed')
    if (!failed.length) return
    const calls = failed.map((n) =>
      state.invocations.find((c) => c.attemptId === state.nodeStates[n.id].currentAttemptId)
    )
    if (
      calls.some((c) => c?.status !== 'failed' || c.kind !== 'execution' || c.providerCallState === 'unknown')
    )
      return
    const ids = failed.map((n) => n.id)
    const conflict = calls.find((c) => ['WRITE_OUT_OF_SCOPE', 'MERGE_UNRESOLVED'].includes(c?.reason ?? ''))
    const afterHandoff = ids.some((id) => state.nodeStates[id].repairStage === 'R2_HANDOFF')
    const afterEscalation = ids.some((id) => state.nodeStates[id].repairStage === 'R3_ESCALATED')
    if (conflict || afterHandoff) {
      const reason = conflict?.reason ?? calls[0]?.reason ?? 'HANDOFF_FAILED'
      const feedback = conflict
        ? '原步骤未能在授权范围内完成。请协调依赖并严格遵守已批准的路径。'
        : '候补成员未完成步骤，请重新界定原步骤的实现方式。'
      const proposal = escalateRecovery(state, reason, ids, feedback, now)
      if (proposal) return proposal
    }
    const revisionable = calls.every(
      (c) =>
        checkedCandidateFailure(c?.reason) ||
        ['INVALID_FILE_BLOCKS', 'OUTPUT_LIMIT', 'TEST_FAILED'].includes(c?.reason ?? '')
    )
    if (!revisionable) return
    if (afterEscalation || afterHandoff)
      return transition(state, { type: 'requestRevision', reason: 'REWORK_LIMIT' })
    const errors = failed.map((node, i) => {
      const call = required(calls[i], 'call')
      const attempt = state.attempts.find((a) => a.id === call.attemptId)
      const files = repairFiles(attempt)
      return `${node.id} · ${call.reason}${files?.length ? ` · ${files.join('、')}` : ''}`
    })
    const syntax = calls.some((c) => checkedCandidateFailure(c?.reason))
    const feedback = `${errors.join('\n')}\n只修复上述问题并复测。输出受限时精简实现，确保完整交付已分配文件。`
    const next = repair(state, syntax ? 'syntax' : 'submission', ids, feedback, now)
    if (next.status === 'running') {
      for (const call of calls)
        if (call && ['INVALID_FILE_BLOCKS', 'OUTPUT_LIMIT'].includes(call.reason ?? ''))
          next.nodeStates[call.nodeId].retryReason = call.reason
    }
    return next
  }

  function progress(state: JobState, now: string) {
    const failed = state.plan.nodes.filter(
      (n) => state.nodeStates[n.id].status === 'failed' && (!n.competition || state.winner === n.id)
    )
    const calls = failed.map((n) =>
      state.invocations.find(
        (c) =>
          c.nodeId === n.id &&
          c.attemptId === state.nodeStates[n.id].currentAttemptId &&
          c.status === 'failed'
      )
    )
    // An interrupted local check has no actionable code diagnostic. Stop before
    // either the handoff path or legacy repair can spend another model call.
    if (
      state.status === 'running' &&
      !state.blockedReason &&
      calls.some((c) => c?.reason === 'CHECK_UNAVAILABLE') &&
      !state.invocations.some((c) => ['running', 'unknown', 'pending', 'cancel_requested'].includes(c.status))
    )
      return transition(state, { type: 'requestRevision', reason: 'CHECK_UNAVAILABLE' })
    const recovery = recoverWave(state, now)
    if (recovery) return recovery
    if (
      (state.policy.automation || state.project?.engineering) &&
      !state.blockedReason &&
      !state.invocations.some((c) => c.status === 'running')
    ) {
      if (failed.length) {
        const ids = failed.map((n) => n.id)
        function repairChecks() {
          // The flattened checks include unavailable tools and failed tests, too.
          const errors = calls.map((call) => {
            if (!call || (!checkedCandidateFailure(call.reason) && call.reason !== 'TEST_FAILED'))
              return undefined
            const attempt = state.attempts.find((a) => a.id === call.attemptId)
            return repairFiles(attempt)?.[0]
          })
          if (!errors.every(Boolean)) return
          const syntax = calls.every((c) => c?.reason === 'INVALID_SYNTAX')
          const feedback = `${syntax ? '请修复文件语法错误' : '请修复检查失败项'} ${errors.join('、')}`
          return repair(state, syntax ? 'syntax' : 'submission', ids, feedback, now)
        }
        function repairFailedNodes() {
          if (calls.every((c) => c?.reason === 'FILE_OPERATION_INCOMPLETE'))
            return repair(
              state,
              'submission',
              ids,
              '文件操作未完成。逐项核对已批准的删除和重命名，删除旧路径并确保重命名目标存在，不要改动其他文件。',
              now
            )
          const unresolved =
            state.integration?.filter(
              (r) =>
                (r.status === 'delegated' || (r.status === 'integrated' && r.conflicts > 0)) &&
                failed.some((n) => n.id === r.resolver)
            ) ?? []
          function handleFailed() {
            // Only a known, settled response can trigger a retry. Reserve the last
            // repair for a clean workspace seeded with explicit desktop decisions.
            const remaining =
              (state.policy.automation?.maxReworks ?? 2) -
              (state.repairs ?? []).filter((r) => !r.visualReserve).length
            const escalate =
              remaining <= 1 || unresolved.some((r: { key: string }) => state.mergeRetries?.includes(r.key))
            const feedback = escalate
              ? '按桌面裁决结果继续集成，保留其他改动并运行测试。'
              : '上次集成仍有冲突标记。逐段核对共同基线和各方修改，保留兼容功能，清除全部冲突标记并运行测试。'
            const retry = repair(state, 'merge', ids, feedback, now)
            if (retry.status === 'running') {
              const list = escalate ? 'escalatedMerges' : 'mergeRetries'
              retry[list] = [
                ...new Set([...(retry[list] ?? []), ...unresolved.map((r: { key: string }) => r.key)]),
              ]
              if (escalate) return integrate(retry) ?? retry
            }
            return retry
          }
          if (
            unresolved.length &&
            calls.every(
              (c) => c?.reason === 'MERGE_UNRESOLVED' && unresolved.some((r) => r.resolver === c.nodeId)
            )
          ) {
            return handleFailed()
          }
          if (
            state.mode === 'smart' &&
            state.policy.automation &&
            state.project &&
            failed.every(
              (n, i) =>
                n.writeScope.length &&
                ['INVALID_FILE_BLOCKS', 'OUTPUT_LIMIT', 'TOOL_LIMIT'].includes(calls[i]?.reason ?? '')
            )
          )
            return repair(
              state,
              'submission',
              ids,
              '上次文件未能解析或被截断。只提交分配文件的精简完整实现，保留已通过的接口。',
              now
            )
          return repairChecks()
        }
        const repairFailedNodesResult = repairFailedNodes()
        if (repairFailedNodesResult) return repairFailedNodesResult
        if (state.winner)
          return transition(state, { type: 'fail', reason: state.failureReason || 'AGENT_FAILED' })
      }
    }
    if (visualNode(state) && !state.blockedReason) return state
    if (state.status === 'running' && !state.blockedReason) reuseIntegration(state, now)
    const next = advance(state)
    if (['testing', 'awaiting_test'].includes(required(next, 'next').status))
      required(next, 'next').subjectHash = hash(required(next, 'next').documents)
    return next
  }

  return { settle, progress }
}
