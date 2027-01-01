import { reviewedCompanion } from '../../../packages/protocol/index.mts'
import type { JobState, PlanningSettings } from '../contracts.mjs'

type TestIdentity = NonNullable<PlanningSettings['companionTest']>

// Keep the legacy plan digest identical when the additional checks are absent.
export function conversationConsent(p: PlanningSettings | undefined) {
  if (!p?.conversationExecution) return {}
  return {
    forbiddenPaths: p.forbiddenPaths,
    ...(p.restrictReads && { restrictReads: true }),
    independentReview: p.independentReview,
    requestedReviewer: p.requestedReviewer,
    autoScopeLimit: p.autoScopeLimit,
    runCompanion: p.runCompanion,
    ...(p.draftUnit && { draftUnit: true }),
    ...(p.companionTest && { companionTest: p.companionTest }),
    ...(p.projectTypes && { projectTypes: true }),
    ...(p.reviewRoot && { reviewRoot: p.reviewRoot }),
  }
}

function currentApproval(state: JobState) {
  const root = state.planning?.reviewRoot
  if (
    !state.planning?.conversationExecution ||
    !root ||
    root !== state.project?.workspaceIdentity ||
    !state.planHash ||
    !(state.planVersion > 0)
  )
    return
  return state.approvals?.findLast(
    (a) => a.gate === 'plan' && a.planVersion === state.planVersion && a.planHash === state.planHash
  )
}

export function hasTypeApproval(state: JobState) {
  const proof = currentApproval(state)
  return !!(
    state.planning?.native &&
    state.planning.projectTypes === true &&
    proof?.approvedBy === 'desktop' &&
    proof.status === 'approved' &&
    proof.reviewedProjectTypes === true
  )
}

export function sameTest(left?: TestIdentity, right?: unknown) {
  if (!left) return false
  const candidate = reviewedCompanion.safeParse(right)
  if (!candidate.success) return false
  const stamp = candidate.data
  if (left.path !== stamp.path || left.hash !== stamp.hash || left.modules?.length !== stamp.modules?.length)
    return false
  return (
    !left.modules ||
    left.modules.every(
      (file, i) => file.path === stamp.modules?.[i].path && file.hash === stamp.modules?.[i].hash
    )
  )
}

export function hasTestApproval(state: JobState) {
  const proof = currentApproval(state)
  return !!(
    state.planning?.runCompanion &&
    proof?.approvedBy === 'desktop' &&
    proof.status === 'approved' &&
    sameTest(state.planning.companionTest, proof.reviewedCompanion)
  )
}
