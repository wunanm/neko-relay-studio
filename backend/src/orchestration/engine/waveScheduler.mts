import type { JobRecord, JobState, RuntimeMember, SqlStore } from '../../contracts.mjs'
import { required } from '../../required.mts'
import { needsReviewTest, readyNodes } from '../graph.mts'
import { integrate } from '../merge.mts'
import { escalateTriage, isPlanning, planDigest, plannerNode } from '../planner.mts'
import { checkpoint, countedCalls } from '../recovery.mts'
import {
  allowed,
  assignedTo,
  choosePlanner,
  chooseTriageModel,
  handoff,
  planningPool,
  priorFailure,
} from '../scheduler.mts'
import { planningMinimum } from '../team.mts'
import { visualNode } from '../visualComparison.mts'
import { transition } from '../workflow.mts'
import type { Services } from './services.mjs'

export function createWaveScheduler({
  hash,
  progress,
  withProfiles,
  reserve,
  lifecycle,
  invoke,
  agents,
  isOnline,
  update,
  markStarted,
  participants,
  readMembers,
}: Services<
  | 'hash'
  | 'progress'
  | 'withProfiles'
  | 'reserve'
  | 'lifecycle'
  | 'invoke'
  | 'agents'
  | 'isOnline'
  | 'update'
  | 'markStarted'
  | 'participants'
> &
  Required<Services<'readMembers'>>) {
  // Reserve a whole ready wave in one transaction. A failed sibling cannot start a partial batch.
  function wave(task: JobRecord, now: string, db: SqlStore, pool: RuntimeMember[]) {
    const initial = task.orchestration
    if (!['running', 'queued'].includes(initial.status)) return
    if (initial.status === 'queued' && initial.project?.shared) {
      // A revised plan may keep already settled writers, but changes the
      // fingerprint of their decisions. Check before any consumer can start.
      const conflict = integrate(initial)
      if (conflict) return conflict
    }
    function startReviewTest() {
      // Review-only recovery starts with a retained candidate rather than a writer.
      // Recheck under the newly approved plan; never reuse the prior test receipt.
      const started = transition(initial, { type: 'start' }, { planHash: planDigest(initial, hash) })
      started.startedAt ??= now
      if (Date.parse(now) - Date.parse(started.startedAt) >= started.policy.budgets.maxWallMs)
        return { ...started, status: 'blocked', blockedReason: 'BUDGET_EXCEEDED', budgetReason: 'TIME_LIMIT' }
      return progress(started, now)
    }
    if (initial.status === 'queued' && needsReviewTest(initial)) {
      return startReviewTest()
    }
    if (initial.status === 'running') {
      const advanced = progress(initial, now)
      if (advanced !== initial) return advanced
    }
    const visual = visualNode(initial)
    const ready = visual ? [visual] : readyNodes(initial).slice(0, initial.planning?.team?.parallelism ?? 4)
    if (!ready.length) return
    const work = { ...task, orchestration: structuredClone(initial) }
    const current = work.orchestration
    if (!visual && current.selection.autoHandoff) {
      function handoffUnavailableMembers() {
        for (const n of current.plan.nodes) {
          if (current.nodeStates[n.id].status !== 'pending' || n.competition) continue
          const from = assignedTo(current, n)
          const member = pool.find((a) => a.agentId === from)
          if (current.handoffs?.[n.id] && (member?.metered || member?.priced)) {
            return { ...initial, status: 'blocked', blockedReason: 'UNKNOWN_RESOURCE_BLOCKED' }
          }
          const health = member?.health
          function matchesReason() {
            return (
              priorFailure(current, from) ??
              (health?.status !== 'available' || health.remaining === 0
                ? (health?.reason ?? 'PINNED_MEMBER_UNAVAILABLE')
                : undefined)
            )
          }
          const reason = matchesReason()
          if (reason && !handoff(current, n, from, reason, withProfiles(pool), now)) {
            return { ...initial, status: 'blocked', blockedReason: reason, blockedNodeId: n.id }
          }
        }
      }
      const handoffUnavailableMembersResult = handoffUnavailableMembers()
      if (handoffUnavailableMembersResult) return handoffUnavailableMembersResult
    }
    for (const node of ready) {
      const state = reserve(work, now, db, node)
      function handleBlocked() {
        return {
          ...initial,
          status: 'blocked',
          blockedReason: state?.blockedReason ?? 'NO_ELIGIBLE_MEMBER',
          budgetReason: state?.blockedReason === 'BUDGET_EXCEEDED' ? state.budgetReason : undefined,
          ...(state?.integrationBudget && { integrationBudget: state.integrationBudget }),
          blockedNodeId: state?.blockedNodeId ?? node.id,
        }
      }
      if (!state || state.status === 'blocked') {
        return handleBlocked()
      }
      work.orchestration = state
      const call = required(state.invocations.at(-1), 'pending')
      function resolveKindAssignmentNodeId(assignment: JobState) {
        return {
          kind: 'assignment',
          nodeId: node.id,
          agentId: call.agentId,
          reason: assignment.assignments
            ? 'scheduled'
            : node.selection?.pinned || assignment.mode === 'single'
              ? 'pinned'
              : 'eligible',
        }
      }
      state.decisions.push(resolveKindAssignmentNodeId(state))
    }
    return work.orchestration
  }

  // A team member can continue its own isolated draft while a slower sibling
  // finishes. Opening a new slot or changing owners still goes through wave().
  async function runSlot(
    task: JobRecord,
    call: import('../../contracts.mjs').RecordedCall,
    controller: AbortController,
    group: import('./services.mjs').WorkGroup
  ) {
    while (!lifecycle.closed && !controller.signal.aborted) {
      const state = await invoke(task, call, controller, group)
      if (
        state?.status !== 'running' ||
        state.plan.strategy !== 'team' ||
        !state.project?.engineering ||
        state.nodeStates[call.nodeId]?.status !== 'pending' ||
        state.nodeStates[call.nodeId].retryReason ||
        !state.invocations.some((i: { status: string }) => i.status === 'running')
      )
        return
      const agent = agents.find((a) => a.agentId === call.agentId)
      if (!agent || (agent.connection && isOnline && !isOnline())) return
      try {
        await agent.prepare?.()
      } catch {
        return
      }
      if (lifecycle.closed || controller.signal.aborted) return
      const next = update(task.id, 'started', (live: JobRecord, now: string, db: SqlStore) => {
        const s = live.orchestration
        if (
          s.status !== 'running' ||
          s.blockedReason ||
          s.failureReason ||
          s.planVersion !== call.planVersion ||
          !s.invocations.some((i) => i.status === 'running') ||
          s.invocations.some((i) => i.status === 'unknown')
        )
          return
        const node = readyNodes(s).find((n) => n.id === call.nodeId)
        if (!node || assignedTo(s, node) !== call.agentId) return
        const reserved = reserve(live, now, db, node)
        if (reserved?.status !== 'running') return
        return markStarted(live, now, db)
      })
      if (next?.orchestration.status !== 'running') return
      task = next
      const previous = call
      call = required(task.orchestration.invocations.at(-1), 'invocation')
      if (call.id === previous.id || call.status !== 'running' || call.nodeId !== previous.nodeId) return
      group.delete(previous.id)
      group.set(call.id, controller)
    }
  }

  function selectPlanningMember(current: JobState, pool: RuntimeMember[]) {
    const profiled = withProfiles(pool)
    const triage = current.decisionTier === 'L1' ? chooseTriageModel(current, profiled) : undefined
    if (current.decisionTier === 'L1' && !triage) escalateTriage(current)
    const flagship = choosePlanner(current, profiled, plannerNode)
    const count = current.planning.memberCount
    const selected = triage && choosePlanner(current, [triage], plannerNode)
    current.planning.memberCount = count
    if (triage && !selected) escalateTriage(current)
    const selection = selected || flagship
    return selection
  }

  async function plan(
    id: string,
    controller: AbortController,
    state: JobState,
    firstPlan?: import('../desktopLaunch.mts').FirstPlan
  ) {
    // Keep transient quota failures local to this planning request.
    const pool = await planningPool(state, agents, controller.signal)
    while (isPlanning(state) && !lifecycle.closed && !controller.signal.aborted) {
      const reserved = update(id, 'planningReservation', (task: JobRecord, now: string, db: SqlStore) => {
        const current = task.orchestration
        if (!isPlanning(current)) return
        if (
          current.policy.budgets.maxCalls - countedCalls(current.invocations) <
          planningMinimum(current.planning.team)
        ) {
          return {
            ...current,
            status: 'blocked',
            blockedReason: 'BUDGET_EXCEEDED',
            budgetReason: 'CALL_LIMIT',
          }
        }
        if (current.planning.native && current.planning.team?.mode === 'fixed') {
          current.planning.checks = current.planning.team.members.map((agentId) => {
            const agent = pool.find((a) => a.agentId === agentId)
            const ok = agent?.health?.status === 'available' && agent.health.remaining !== 0
            return {
              agentId,
              ok,
              recheck: agent && 'probeFailure' in agent ? agent.probeFailure : undefined,
              ...(!ok && { reason: agent?.health?.reason ?? 'PINNED_MEMBER_UNAVAILABLE' }),
            }
          })
        }
        const selection = selectPlanningMember(current, pool)
        if (!selection) return { ...current, status: 'blocked', blockedReason: 'NO_PLANNER' }
        const team = current.planning.team
        if (team && current.planning.memberCount < (team.mode === 'auto' ? 1 : team.size))
          return { ...current, status: 'blocked', blockedReason: 'TEAM_UNAVAILABLE' }
        current.decisions.push(selection)
        return reserve(task, now, db, { ...plannerNode, selection: { pinned: selection.agentId } })
      })
      if (!reserved || !isPlanning(reserved.orchestration)) return
      const task = update(id, 'planningStarted', markStarted)
      if (!task || !isPlanning(task.orchestration)) return
      const call = required(task.orchestration.invocations.at(-1), 'invocation')
      const child = task.orchestration.decisionTier === 'L1' ? new AbortController() : undefined
      const stop = () => child?.abort(controller.signal.reason)
      if (child) {
        if (controller.signal.aborted) stop()
        else controller.signal.addEventListener('abort', stop, { once: true })
      }
      const next = await invoke(task, call, child ?? controller, undefined, pool, false, firstPlan).finally(
        () => controller.signal.removeEventListener('abort', stop)
      )
      if (!next) return
      state = next
    }
  }

  function waitOffline(id: string, state: JobState) {
    if (!isOnline || isOnline()) return false
    const remote = (a?: RuntimeMember) => a?.connection && a.providerId !== 'local'
    const agents = participants(readMembers(id))
    const needsConnection = isPlanning(state)
      ? agents.filter((a: RuntimeMember) => allowed(a, state, true)).every(remote)
      : (visualNode(state) ? [required(visualNode(state), 'visualNode')] : readyNodes(state)).some((node) =>
          remote(
            agents.find(
              (a: { agentId: string }) =>
                a.agentId === (assignedTo(state, node) ?? state.selection.candidates?.[0])
            )
          )
        )
    if (!needsConnection) return false
    update(id, 'offline', (task: JobRecord, now: string) => {
      const current = task.orchestration
      if (current.status === state.status) return checkpoint(current, current.status, 'offline', now)
    })
    return true
  }

  return { wave, runSlot, plan, waitOffline }
}
