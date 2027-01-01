import { randomUUID } from 'node:crypto'
import type { JobRecord, JobState, RuntimeMember, SqlStore, StepSpec } from '../../contracts.mjs'
import { errorInfo } from '../../errorInfo.mts'
import { required as requireField } from '../../required.mts'
import { budgetIssue } from '../dailyBudget.mts'
import { registration, triageTimeoutMs } from '../drivers/catalog.mts'
import { toolPermissions, usesTools } from '../engineering.mts'
import { integrationMeter } from '../integration.mts'
import { quote, taskCommitment, toolQuote, validRates } from '../ledger.mts'
import { lessonPrompt } from '../lessons.mts'
import { hasMemberConsent, incompatibleAcpWrite } from '../memberConsent.mts'
import { acpReferences, nativeKey, nativePrompt } from '../native.mts'
import { isPlanning, planDigest } from '../planner.mts'
import { candidateIds } from '../planValidator.mts'
import { reviewText } from '../project.mts'
import { contextText } from '../projectContext.mts'
import { countedCalls } from '../recovery.mts'
import { reviewerLimit } from '../review.mts'
import { assignedTo } from '../scheduler.mts'
import { committedMicros } from '../settlement.mts'
import { triagePrompt } from '../tieredPlan.mts'
import { toolExchange } from '../toolExchange.mts'
import { visualId } from '../visualComparison.mts'
import { transition } from '../workflow.mts'
import { previousFeedback, promptFor } from './promptBuilder.mts'
import type { Services } from './services.mjs'

function isTriage(state: JobState) {
  return isPlanning(state) && state.decisionTier === 'L1'
}

export function createReservation({
  participants,
  suggestLesson,
  originFor,
  checks,
  verifiedGrants,
  hash,
  learningStamp,
}: Services<
  'participants' | 'suggestLesson' | 'originFor' | 'checks' | 'verifiedGrants' | 'hash' | 'learningStamp'
>) {
  function reserve(task: JobRecord, now: string, db: SqlStore, node: StepSpec) {
    const agents = participants(task)
    const state = task.orchestration
    const planning = isPlanning(state)
    if (!planning && !['queued', 'running'].includes(state.status)) return
    const comparing = node.id === visualId && state.planning?.visual
    const auxiliary = node.auxiliary,
      tool = auxiliary?.tool
    const nodes = planning || comparing || auxiliary ? [node] : state.plan.nodes
    const assigned = (n: StepSpec) => n.auxiliary?.agentId ?? assignedTo(state, n)
    const reviewing = !comparing && node.role === 'reviewer' && state.workflow === 'independent_review'
    const author = assigned(nodes[0]) ?? state.selection.candidates?.[0]
    const authors = new Map<string, string[]>(
      nodes.map((n) => {
        const ids = state.attempts.filter((a) => a.nodeId === n.id).map((a) => a.agentId)
        return [n.id, ids.length ? ids : [assigned(n) ?? author].filter(Boolean)]
      })
    )
    const options = {
      mode: state.mode,
      singleAgent: author,
      selection: state.selection,
      agents,
      authorsByTarget: authors,
    }
    const { maxTokens, maxCalls, maxWallMs, maxCost } = state.policy.budgets
    const remainingCalls = maxCalls - countedCalls(state.invocations)
    const elapsed = state.startedAt ? Date.parse(now) - Date.parse(state.startedAt) : 0
    const pending = nodes.filter((n) => state.nodeStates[n.id].status === 'pending')
    const budgetStop = (budgetReason: string) => ({
      ...state,
      status: 'blocked' as const,
      blockedReason: 'BUDGET_EXCEEDED',
      budgetReason,
    })
    function checkTimeAndCallBudget() {
      if (
        remainingCalls < pending.length + Number(!!state.planning?.visual && !planning && !comparing) ||
        elapsed >= maxWallMs
      ) {
        return budgetStop(elapsed >= maxWallMs ? 'TIME_LIMIT' : 'CALL_LIMIT')
      }
    }
    const checkTimeAndCallBudgetResult = checkTimeAndCallBudget()
    if (checkTimeAndCallBudgetResult) return checkTimeAndCallBudgetResult

    let selectedId = auxiliary?.agentId
    function selectPinnedCandidate() {
      try {
        // Avoid paying for a draft if its pinned reviewer is already unavailable.
        for (const n of auxiliary ? [] : pending) {
          const pinned = agents.find((a: { agentId: string }) => a.agentId === (assigned(n) ?? author))
          if (pinned?.health?.status === 'unavailable' && pinned.health.reason) {
            return { ...state, status: 'blocked', blockedReason: pinned.health.reason, blockedNodeId: n.id }
          }
          if (n.id !== node.id && !assigned(n)) continue
          const bound = assigned(n) ? { ...n, selection: { ...n.selection, pinned: assigned(n) } } : n
          const [candidate] = candidateIds(
            bound,
            state.project
              ? {
                  ...options,
                  agents: agents.map((a) => ({ ...a, enforcement: { fileWrite: 'engine_mediated' } })),
                }
              : options
          )
          if (n.id === node.id) selectedId = candidate
        }
      } catch (error) {
        return {
          ...state,
          status: 'blocked',
          blockedReason: String(errorInfo(error).code ?? 'NO_ELIGIBLE_MEMBER'),
        }
      }
    }
    const selectPinnedCandidateResult = selectPinnedCandidate()
    if (selectPinnedCandidateResult) return selectPinnedCandidateResult

    function selectExecutionMember(selectedId: string | undefined) {
      if (!selectedId) return { ...state, status: 'blocked', blockedReason: 'AGENT_NOT_REGISTERED' }
      const agentId = selectedId
      const selected: RuntimeMember | undefined = tool
        ? {
            agentId,
            displayName: `MCP · ${tool.name}`,
            modelId: tool.name,
            providerId: 'mcp',
            connection: { connectionId: 'mcp', configVersion: tool.manifest, accountKey: null },
            async run() {
              return {}
            },
          }
        : agents.find((a: { agentId: string }) => a.agentId === agentId)

      if (typeof selected?.run !== 'function')
        return { ...state, status: 'blocked', blockedReason: 'AGENT_NOT_REGISTERED' }
      const agent = selected

      if (!hasMemberConsent(state, agent))
        return { ...state, status: 'blocked', blockedReason: 'MEMBER_CONSENT' }

      return { agentId, agent }
    }
    const access = selectExecutionMember(selectedId)
    if (!access.agent) return access
    const { agentId, agent } = access
    function exceedsReviewLimit() {
      return (
        reviewing &&
        reviewText(state).length > reviewerLimit(agent.contextWindow ?? agent.capabilities?.contextWindow)
      )
    }
    if (exceedsReviewLimit()) {
      return { ...state, status: 'blocked', blockedReason: 'REVIEW_CONTEXT_LIMIT' }
    }
    const charged = state.invocations.filter((c) => c.providerCallState !== 'definitely_not_executed')
    const meter = integrationMeter(state, node)
    function checkMeterLimit() {
      if (meter?.limit && (meter.status === 'unknown' || meter.status === 'exhausted'))
        return { ...state, status: 'blocked', blockedReason: 'BUDGET_EXCEEDED', integrationBudget: meter }
    }
    const checkMeterLimitResult = checkMeterLimit()
    if (checkMeterLimitResult) return checkMeterLimitResult

    const heldMicros =
      maxCost?.currency === 'CNY'
        ? taskCommitment(db, task)
        : charged.reduce((sum, c) => sum + committedMicros(c), 0)
    const spentTokens = charged.reduce(
      (sum, c) =>
        sum +
        (c.usage ? c.usage.input + c.usage.output : c.quote ? c.quote.inputLimit + c.quote.outputLimit : 0),
      0
    )
    function overBudget() {
      if (maxTokens !== undefined && spentTokens > maxTokens) return budgetStop('TOKEN_LIMIT')
      if (maxCost?.currency === 'CNY' && heldMicros > Math.round(maxCost.amount * 1e6))
        return budgetStop('COST_LIMIT')
    }
    const spent = overBudget()
    if (spent) return spent
    function estimateRounds() {
      function resolveExtra() {
        return state.policy.automation
          ? Math.max(
              0,
              state.policy.automation.maxReworks +
                (state.policy.automation.visualReserve ?? 0) -
                (state.repairs?.length ?? 0)
            )
          : state.plan?.strategy === 'review_loop' && !state.reviews?.length
            ? 1
            : 0
      }
      const extra = resolveExtra()
      const retryReason = state.nodeStates[node.id]?.retryReason
      const writing = !!(state.project && node.writeScope.length)
      function resolveCeiling() {
        return writing ? (retryReason === 'OUTPUT_LIMIT' ? 24576 : 12288) : 4096
      }
      const ceiling = resolveCeiling()
      const required = Math.max(1, pending.filter((n: StepSpec) => assigned(n) === agentId).length)
      const roundsLeft =
        planning && state.planning?.conversationExecution
          ? 2
          : comparing || retryReason === 'OUTPUT_LIMIT'
            ? required
            : required + extra
      return { retryReason, writing, ceiling, roundsLeft, required }
    }
    const { retryReason, writing, ceiling, roundsLeft, required } = estimateRounds()

    function supportsWrites() {
      if (!writing) return true
      if (incompatibleAcpWrite(state, agent)) return false
      return !!agent.runNative || !(state.project.shared || state.project.fileOps)
    }
    if (!supportsWrites()) return { ...state, status: 'blocked', blockedReason: 'NATIVE_UNAVAILABLE' }
    function estimateInputs() {
      const usingTools =
        agent.functionCalling && writing && state.planning?.native && state.project.nativeBase
      // Snapshot once for the first draft. Pricing and execution must use the same
      // check even if other tasks finish while this invocation is queued.
      const lesson =
        !planning &&
        !comparing &&
        !auxiliary &&
        !reviewing &&
        !state.attempts.some((a) => a.nodeId === node.id && a.planVersion === state.planVersion)
          ? suggestLesson?.(task, node, originFor(agent))
          : undefined
      const reminder = lessonPrompt(lesson)
      const priceInput = usingTools
        ? JSON.stringify(
            toolExchange(
              state,
              node,
              reminder +
                nativePrompt(task, node, previousFeedback(state, node.id)) +
                (state.context?.conversation ? contextText(state, node) : ''),
              nativeKey(state, node, { ...agent, modelId: requireField(agent.modelId, 'modelId') })
            )
          )
        : null
      const available = {
        maxTokens: maxTokens === undefined ? undefined : maxTokens - spentTokens,
        maxCost: maxCost && { ...maxCost, amount: maxCost.amount - heldMicros / 1e6 },
      }
      return { usingTools, lesson, reminder, priceInput, available }
    }
    const { usingTools, lesson, reminder, priceInput, available } = estimateInputs()

    function resolvePricing() {
      if (!validRates(agent.billingRates)) return
      return usingTools
        ? toolQuote(
            requireField(priceInput, 'priceInput'),
            available,
            roundsLeft,
            retryReason === 'OUTPUT_LIMIT',
            required,
            agent.billingRates
          )
        : quote(
            isTriage(state)
              ? triagePrompt(task)
              : (auxiliary?.prompt ?? reminder + promptFor(task, node, agent)),
            {
              ...available,
              maxCost: maxCost && {
                ...maxCost,
                amount: requireField(available.maxCost, 'available.maxCost').amount / roundsLeft,
              },
            },
            auxiliary
              ? 0
              : comparing
                ? requireField(state.testResult, 'state.testResult').visual?.detailId
                  ? 4
                  : 3
                : (state.context?.attachments?.length ?? 0),
            isTriage(state) ? 512 : ceiling,
            agent.billingRates
          )
    }
    const pricing = !agent.priced ? null : resolvePricing()
    function unavailableQuote() {
      if (!validRates(agent.billingRates)) return budgetStop('NO_QUOTE')
      if (available.maxTokens !== undefined && available.maxTokens <= 0) return budgetStop('TOKEN_LIMIT')
      return budgetStop('COST_LIMIT')
    }
    function checkQuote() {
      if (
        pricing &&
        maxCost &&
        (!Number.isSafeInteger(pricing.reservedMicros) ||
          pricing.reservedMicros < 0 ||
          heldMicros + pricing.reservedMicros > Math.floor(maxCost.amount * 1e6))
      )
        return budgetStop('COST_LIMIT')
      if (auxiliary && maxCost && !pricing && !tool?.free)
        return { ...state, status: 'blocked', blockedReason: 'UNKNOWN_RESOURCE_BLOCKED' }
      const issue = budgetIssue(
        db,
        task,
        now,
        agentId,
        tool?.free ? { reservedMicros: 0 } : (pricing ?? undefined)
      )
      if (issue) return { ...state, status: 'blocked', blockedReason: issue }
      if (agent.priced && !pricing) return unavailableQuote()
      if (
        maxTokens !== undefined &&
        !tool?.free &&
        (tool ||
          pending.some(
            (n: StepSpec) =>
              !agents.find((a: { agentId: string }) => a.agentId === (assigned(n) ?? author))?.priced
          ))
      ) {
        return { ...state, status: 'blocked', blockedReason: 'TOKEN_LIMIT_UNSUPPORTED' }
      }
      if (!auxiliary && agent.connection && !checks.delivery && state.policy.approval.merge !== 'required') {
        return { ...state, status: 'blocked', blockedReason: 'DELIVERY_REVIEW_REQUIRED' }
      }
    }
    const checkQuoteResult = checkQuote()
    if (checkQuoteResult) return checkQuoteResult

    function checkGrantLimits() {
      const approved = agent.metered || agent.priced ? verifiedGrants(db, state, agent, now) : []

      if (!approved) return { ...state, status: 'blocked', blockedReason: 'UNKNOWN_RESOURCE_BLOCKED' }
      const grants = approved
      if (grants.some((g) => charged.filter((c) => c.grantIds.includes(g.id)).length >= g.limits.maxCalls)) {
        return budgetStop('GRANT_CALL_LIMIT')
      }

      return { grants }
    }
    const limits = checkGrantLimits()
    if ('status' in limits) return limits
    const { grants } = limits
    const triage = isTriage(state)
    const runtime = Math.min(
      triage ? triageTimeoutMs(agent.agentId) : Infinity,
      maxWallMs - elapsed,
      ...grants.flatMap((g) => [g.limits.maxWallMs, Date.parse(g.expiresAt) - Date.parse(now)])
    )
    function reserveInvocation() {
      const running =
        state.status === 'queued'
          ? transition(state, { type: 'start' }, { planHash: planDigest(state, hash) })
          : state
      running.startedAt ??= now
      const permissions = {
        readScopes: [],
        writeScopes: [],
        toolClasses: [],
        exec: 'none',
        network: false,
        credentials: [],
        maxRuntimeMs: runtime,
        ...(triage && { maxOutputTokens: 512 }),
        ...(!auxiliary && usesTools(state, node) && toolPermissions(state, node)),
      }
      function resolveExecNativeReadScopes() {
        return {
          exec: 'native',
          readScopes: agent.acpFiles
            ? [...new Set([...node.writeScope, ...acpReferences(state, node)])]
            : ['workspace'],
          writeScopes: node.writeScope,
          toolClasses: agent.acpFiles
            ? ['read', 'edit']
            : usingTools
              ? [
                  'list',
                  'read',
                  'search',
                  'edit',
                  'check_js',
                  'test',
                  'build',
                  ...(state.planning.mcp ? ['mcp'] : []),
                ]
              : ['read', 'search', 'edit', 'command', 'test'],
        }
      }
      if (state.planning?.native && state.project?.nativeBase && node.writeScope.length && agent.runNative)
        Object.assign(permissions, resolveExecNativeReadScopes())
      const { repairRound } = state.nodeStates[node.id]
      function resolveBinding() {
        return {
          nodeId: node.id,
          role: node.role,
          duty: node.duty,
          origin: originFor(agent),
          externalBilling: !!agent.explicit,
          taskType: state.plan?.taskType,
          difficulty: node.difficulty,
          repairRound,
          retryReason,
          planVersion: state.planVersion,
          agentId,
          providerId: agent.providerId ?? 'local',
          quotaRemaining: agent.health?.remaining,
          modelId: requireField(agent.modelId, 'modelId'),
          modelVersion: agent.modelVersion ?? null,
          displayName: agent.displayName,
          ...(agent.profile != null && { profile: agent.profile }),
          effort: triage
            ? 'low'
            : (agent.reasoningEffort ??
              registration(agentId)?.defaultEffort?.(
                requireField(agent.modelId, 'modelId'),
                !!(planning || reviewing || comparing)
              )),
          effectivePermissions: {
            ...permissions,
            permissionsHash: hash(permissions),
            computedAt: now,
            policyVersion: 1,
          },
        }
      }
      const binding = resolveBinding()
      const attemptId = randomUUID()
      const id = randomUUID()
      const leaseId = randomUUID()
      const reservationId = randomUUID()
      running.nodeStates[node.id] = {
        status: 'assigned',
        currentAttemptId: attemptId,
        updatedAt: now,
        repairRound,
        repairStage: state.nodeStates[node.id].repairStage ?? (state.decisionTier ? 'none' : undefined),
        inPlaceRepairs: state.nodeStates[node.id].inPlaceRepairs,
        retryReason,
      }
      running.attempts.push({
        ...binding,
        ...(lesson && { lesson }),
        learningGeneration: learningStamp?.(),
        id: attemptId,
        status: 'pending',
        idempotencyKey: attemptId,
      })
      function resolveBindingReservedAtNow() {
        return {
          ...binding,
          reservedAt: now,
          ...(meter && { integrationBudget: meter }),
          id,
          taskId: task.id,
          attemptId,
          kind: planning
            ? state.planning.repair
              ? 'plan_repair'
              : 'planner'
            : comparing
              ? 'visual_review'
              : reviewing
                ? 'review'
                : 'execution',
          ...(reviewing
            ? {
                targetHash: hash(state.documents),
                structuredReview: agent.structuredReview as boolean | undefined,
              }
            : {}),
          status: 'pending',
          providerCallState: 'not_started',
          idempotencyKey: id,
          connection: agent.connection
            ? { ...agent.connection }
            : {
                connectionId: agentId,
                configVersion: (agent.configVersion as string | number | undefined) ?? 1,
                accountKey: 'offline',
              },
          grantIds: grants.map((g: { id: string }) => g.id),
          resourceReservationIds: [reservationId],
          executionLeaseIds: [leaseId],
        }
      }
      running.invocations.push(resolveBindingReservedAtNow())
      if (tool?.free) requireField(running.invocations.at(-1), 'at').billedMicros = 0
      running.executionLeases ??= []
      running.executionLeases.push({
        id: leaseId,
        taskId: task.id,
        invocationId: id,
        agentId,
        providerId: agent.providerId ?? 'local',
        slotKey: `${task.id}:${node.id}`,
        status: 'held',
        acquiredAt: now,
      })
      running.reservations ??= []
      running.reservations.push({
        id: reservationId,
        taskId: task.id,
        invocationId: id,
        resourceKey: task.id,
        unit: 'calls',
        reservedAmount: 1,
        status: 'held',
      })
      for (const grant of grants) {
        const holdId = randomUUID()
        running.reservations.push({
          id: holdId,
          taskId: task.id,
          invocationId: id,
          grantId: grant.id,
          resourceKey: agent.modelId,
          unit: grant.kind,
          reservedAmount: null,
          status: 'held',
        })
        requireField(running.invocations.at(-1)?.resourceReservationIds, 'resourceReservationIds').push(
          holdId
        )
      }
      if (pricing) {
        const costId = randomUUID()
        const call = requireField(running.invocations.at(-1), 'call')
        call.quote = pricing
        requireField(call.resourceReservationIds, 'resourceReservationIds').push(costId)
        running.reservations.push({
          id: costId,
          taskId: task.id,
          invocationId: id,
          unit: 'CNY',
          resourceKey: agent.modelId,
          reservedAmount: pricing.reservedMicros / 1000000,
          status: 'held',
        })
      }
      return running
    }
    return reserveInvocation()
  }

  return reserve
}
