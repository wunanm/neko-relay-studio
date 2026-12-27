import type { Services } from './services.mjs'
import { required } from '../../required.mts'
import type { JobState, JobRecord } from '../../contracts.mjs'
import type { SqlStore } from '../../contracts.mjs'
import { isPlanning } from '../planner.mts'

type Grant = JobState['grants'][number]
type LimitedGrant = Grant & { limits: { maxCalls: number; maxWallMs: number } }
function hasValidLimits(grant: Grant | undefined): grant is LimitedGrant {
  const { maxCalls, maxWallMs, maxTokens } = grant?.limits ?? {}
  return (
    maxTokens === undefined &&
    typeof maxCalls === 'number' &&
    Number.isSafeInteger(maxCalls) &&
    maxCalls > 0 &&
    typeof maxWallMs === 'number' &&
    Number.isSafeInteger(maxWallMs) &&
    maxWallMs > 0
  )
}
// Hosted providers require both a task grant and fresh server-side verification.
export function createGrantChecks({
  resources,
  hash,
  participants,
}: Services<'resources' | 'hash' | 'participants'>) {
  function verifiedGrants(
    db: SqlStore,
    state: JobState,
    agent: import('../../contracts.mjs').RuntimeMember,
    now: string
  ) {
    if (!resources?.verifyGrant || !agent.current?.()) return
    const billing = state.launch?.billing
    const bound = Array.isArray(billing) && billing.find((item) => item.agentId === agent.agentId)
    if (bound && (!agent.billingRates || hash(agent.billingRates) !== bound.ratesHash)) return
    const kinds = agent.priced ? ['unknown_quota'] : ['unknown_quota', 'unknown_cost']
    const candidates = kinds.map((kind) =>
      state.grants.find(
        (g) =>
          g.kind === kind &&
          !g.revokedAt &&
          Date.parse(g.expiresAt) > Date.parse(now) &&
          g.scope.providerId === agent.providerId &&
          hash(g.scope.connection) === hash(agent.connection) &&
          agent.modelId !== undefined &&
          g.scope.resourceKeys.includes(agent.modelId)
      )
    )
    const grants = candidates.filter(hasValidLimits)
    if (grants.length !== kinds.length) return
    for (const g of grants) {
      const cap = g.providerSpendCap
      const verified = resources.verifyGrant(db, g.scope, g.kind, cap?.capId, state.policy.budgets)
      if (verified?.authorized !== true) return
      if (g.kind === 'unknown_cost') {
        const live = verified.providerSpendCap
        const budget = state.policy.budgets.maxCost
        if (
          !live ||
          !cap ||
          live.enforcement !== cap.enforcement ||
          live.capId !== cap.capId ||
          live.currency !== cap.currency ||
          !(live.amount > 0) ||
          live.amount > cap.amount ||
          !(Date.parse(live.expiresAt) >= Date.parse(g.expiresAt)) ||
          (budget && (budget.currency !== live.currency || live.amount > budget.amount))
        )
          return
      }
    }
    return grants
  }

  function markStarted(task: JobRecord, now: string, db: SqlStore) {
    const agents = participants(task)
    const state = task.orchestration
    if (state.status !== 'running' && !isPlanning(state)) return
    const pending = state.invocations.filter((call) => call.status === 'pending')
    for (const call of pending) {
      const agent = agents.find((a: { agentId: string }) => a.agentId === call.agentId)
      if (
        !agent ||
        ((agent.metered || agent.priced) &&
          (!verifiedGrants(db, state, agent, now)?.every((g) => call.grantIds.includes(g.id)) ||
            (agent.priced &&
              (!call.quote || !agent.billingRates || hash(call.quote.rates) !== hash(agent.billingRates)))))
      ) {
        for (const c of pending) {
          c.status = 'cancelled'
          required(
            state.attempts.find((a) => a.id === c.attemptId),
            'find'
          ).status = 'cancelled'
          state.nodeStates[c.nodeId].status = 'pending'
          for (const hold of [...state.reservations, ...state.executionLeases]) {
            if (hold.invocationId === c.id) Object.assign(hold, { status: 'released', releasedAt: now })
          }
        }
        return { ...state, status: 'blocked', blockedReason: 'UNKNOWN_RESOURCE_BLOCKED' }
      }
    }
    for (const call of pending) {
      Object.assign(call, {
        status: 'running',
        startedAt: now,
        providerCallStartedAt: now,
        providerCallState: 'unknown',
      })
      Object.assign(
        required(
          state.attempts.find((a) => a.id === call.attemptId),
          '执行记录'
        ),
        { status: 'running', startedAt: now }
      )
      Object.assign(state.nodeStates[call.nodeId], { status: 'running', updatedAt: now })
    }
    return state
  }

  return { verifiedGrants, markStarted }
}
