import type { JobState } from '../contracts.mjs'
import { countedCalls } from './recovery.mts'

// The same eligibility rules determine what a device may offer and what the
// amendment handler will accept. A device cannot increase the call limit.
export function canAmend(s: JobState) {
  return (
    !!s.plan &&
    [
      'awaiting_approval',
      'awaiting_test',
      'needs_revision',
      'awaiting_merge_approval',
      'awaiting_selection',
    ].includes(s.status) &&
    !s.invocations.some((c) => ['pending', 'running', 'cancel_requested', 'unknown'].includes(c.status))
  )
}

export function canReviseFinal(s: JobState) {
  return (
    s.status === 'awaiting_merge_approval' &&
    !s.project &&
    !!s.plan &&
    s.plan.strategy !== 'race' &&
    s.workflow !== 'independent_review' &&
    s.plan.nodes.every(
      (n) => n.role !== 'reviewer' && s.nodeStates[n.id]?.status === 'succeeded' && !!s.outputs?.[n.id]
    )
  )
}
export function revisionScope(s: JobState, final: boolean) {
  const nodes = s.plan?.nodes ?? []
  const kept = final
    ? nodes.filter((n) => nodes.some((child) => child.dependsOn.includes(n.id))).map((n) => n.id)
    : []
  const rerun = nodes.filter((n) => !kept.includes(n.id)).map((n) => n.id)
  return { kept, rerun, requiredCalls: countedCalls(s.invocations) + rerun.length }
}
export function phoneAmendments(s: JobState, enabled: boolean) {
  if (!enabled || !canAmend(s)) return { amend: false, amendFinal: false }
  const budget = s.policy.budgets.maxCalls
  const amend = revisionScope(s, false).requiredCalls <= budget
  const local = canReviseFinal(s) ? revisionScope(s, true) : undefined
  return {
    amend,
    amendFinal: !!local && local.kept.length > 0 && local.rerun.length > 0 && local.requiredCalls <= budget,
  }
}
