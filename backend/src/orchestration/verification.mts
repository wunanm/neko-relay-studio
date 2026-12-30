import { randomUUID } from 'node:crypto'
import type { JobRecord } from '../contracts.mjs'
import { required } from '../required.mts'
import { acceptanceResults } from './acceptance.mts'
import { repair as repairApproved, testOwners } from './repair.mts'
import { transition } from './workflow.mts'

function missingReviewer(state: JobRecord['orchestration']) {
  const requested = state.planning?.requestedReviewer
  return (
    state.planning?.independentReview &&
    (state.workflow !== 'independent_review' || (requested && state.reviews?.at(-1)?.agentId !== requested))
  )
}
export function verifyDelivery(
  task: JobRecord,
  now: string,
  {
    hash,
    checks,
    documentContext,
    reviewTargets,
    repair = repairApproved,
  }: {
    repair?: typeof repairApproved
    hash: (value: unknown) => string
    checks: Record<string, unknown>
    documentContext: typeof import('./engine/review.mts').documentContext
    reviewTargets: typeof import('./engine/review.mts').reviewTargets
  }
) {
  const state = task.orchestration
  if (state.status !== 'verifying') return
  const ctx = { ...documentContext(state, hash), now }
  const adopted = state.decisions.findLast(
    (d): d is { kind: string; adoptedAttemptId: string; nodeId: string } =>
      'kind' in d &&
      'adoptedAttemptId' in d &&
      typeof d.adoptedAttemptId === 'string' &&
      'nodeId' in d &&
      typeof d.nodeId === 'string' &&
      d.kind === 'scope' &&
      !!d.adoptedAttemptId &&
      state.nodeStates[d.nodeId]?.currentAttemptId === d.adoptedAttemptId
  )
  const call =
    state.invocations.findLast(
      (i) =>
        i.kind === 'execution' && i.status === 'succeeded' && (!state.winner || i.nodeId === state.winner)
    ) ??
    (adopted && {
      nodeId: adopted.nodeId,
      attemptId: adopted.adoptedAttemptId,
      agentId: state.assignments[adopted.nodeId],
    })
  const review = state.reviews?.at(-1)
  if (missingReviewer(state)) return transition(state, { type: 'fail', reason: 'REVIEW_REQUIRED' })
  if (
    state.workflow === 'independent_review' &&
    (!review?.passed ||
      review.subjectHash !== ctx.subjectHash ||
      (state.plan.strategy === 'team'
        ? hash(review.authorAttemptIds) !== hash(reviewTargets(state)) ||
          state.attempts.some(
            (a) =>
              Array.isArray(review.authorAttemptIds) &&
              review.authorAttemptIds.includes(a.id) &&
              a.agentId === review.agentId
          )
        : review.authorAttemptId !== required(call, 'call').attemptId ||
          review.agentId === required(call, 'call').agentId))
  ) {
    return transition(state, { type: 'fail', reason: 'REVIEW_REQUIRED' })
  }
  const delivery = state.project ? JSON.stringify(state.documents) : state.documents['result.md']
  const acceptanceIds = state.plan.acceptanceCriteria.map((a: { id: string }) => a.id)
  const gates = state.policy.requiredGates.filter(
    (id) =>
      id !== 'node_test' || !(state.project?.test || state.project?.pytest || state.project?.projectTests)
  )
  /** Project gates enrich an engine report with file-specific observations. */

  const reports: {
    id: string
    gateId: string
    status: string
    validity: string
    source: string
    kind: string
    acceptanceIds: string[]
    acceptanceDefHash: string
    planVersion: number
    nodeId: string
    attemptId: string
    startedAt: string
    endedAt: string
    subject: { scope: string; treeHash: string }
    reviewInvocationId?: string
    checks?: object[]
    integration?: object
    cases?: { id: string; status: string }[]
    failure?: { paths: string[]; summary: string }
    visual?: { status: string }
  }[] = [...new Set(['delivery', ...gates])].map((gateId) => {
    // A format check alone requires explicit human approval of the content.
    const check = Object.hasOwn(checks, gateId)
      ? checks[gateId]
      : gateId === 'delivery' && state.policy.approval.merge === 'required'
        ? (_: unknown, text: string) => Boolean(text.trim())
        : null
    let status = 'not_run'
    if (typeof check === 'function') {
      try {
        status = check(task.command, delivery) === true ? 'passed' : 'failed'
      } catch {
        status = 'failed'
      }
    }
    const receipt = gateId === 'delivery' && !state.project && !Object.hasOwn(checks, gateId)
    if (gateId === 'delivery' && !state.project && !delivery?.trim()) status = 'failed'
    if (
      gateId === 'delivery' &&
      state.verificationTier === 'V0' &&
      (!delivery?.isWellFormed() || delivery.includes('\0'))
    )
      status = 'failed'
    if (receipt && status === 'passed') status = 'received'
    return {
      id: randomUUID(),
      gateId,
      status,
      validity: 'valid',
      source: 'engine',
      kind: receipt ? 'non_empty_check' : gateId === 'delivery' ? 'requirement_acceptance' : 'automated_test',
      acceptanceIds,
      acceptanceDefHash: ctx.acceptanceDefHash,
      planVersion: state.planVersion,
      nodeId: required(call, 'call').nodeId,
      attemptId: required(call, 'call').attemptId,
      startedAt: now,
      endedAt: now,
      subject: { scope: 'integrated_tree', treeHash: ctx.subjectHash },
    }
  })
  if (review) reports[0].reviewInvocationId = review.invocationId
  function applyStateProject() {
    const checks = state.attempts
      .filter(
        (a) =>
          state.nodeStates[a.nodeId]?.currentAttemptId === a.id &&
          state.nodeStates[a.nodeId].status === 'succeeded'
      )
      .flatMap((a) => a.checks ?? [])
    reports[0].kind = 'static_check'
    reports[0].checks = checks
    const targeted = state.attempts
      .filter(
        (a) =>
          state.nodeStates[a.nodeId]?.currentAttemptId === a.id &&
          state.nodeStates[a.nodeId].status === 'succeeded'
      )
      .flatMap((a) => a.targetChecks ?? [])
    if (targeted.length)
      reports.push({
        ...reports[0],
        id: randomUUID(),
        kind: 'static_check',
        gateId: 'targeted',
        checks: targeted,
        status: targeted.some(
          (c) => c.status === 'failed' || c.status === 'unavailable' || (!c.status && !c.passed)
        )
          ? 'failed'
          : 'passed',
      })
    if (state.integration) reports[0].integration = state.integration
    if (state.projectRun) {
      const run = state.projectRun
      reports.push({
        ...reports[0],
        id: randomUUID(),
        kind: 'project_scripts',
        gateId: 'project_scripts',
        ...run,
        status: state.testResult && !run.detail ? 'passed' : 'failed',
      })
    }
    if (state.buildResult)
      reports.push({
        ...reports[0],
        id: randomUUID(),
        kind: 'automated_build',
        gateId: 'build',
        ...state.buildResult,
      })
    if (state.testResult)
      reports.push({
        ...reports[0],
        id: randomUUID(),
        kind: 'automated_test',
        gateId: state.testResult.screenshots ? 'browser_test' : 'node_test',
        ...state.testResult,
      })
  }
  if (state.project) {
    applyStateProject()
  }
  // Attribute only file-specific cases to an author. A team result is never a personal score.
  const test = reports.find((r) => ['node_test', 'browser_test'].includes(r.gateId))
  function applyTest() {
    const owners = new Map()
    for (const node of state.plan.nodes) {
      const current = state.nodeStates[node.id]
      if (current.status === 'succeeded')
        for (const file of node.writeScope) owners.set(file, current.currentAttemptId)
    }
    for (const [file, attemptId] of owners) {
      if (state.project.shared?.some((g) => g.file === file)) continue
      const cases = required(test, 'test').cases?.filter((c) =>
        state.project.suite?.cases.some((d) => d.id === c.id && d.file === file)
      )
      const failed = required(test, 'test').failure?.paths?.includes(file)
      if (!failed && !cases?.length) continue
      const attempt = required(
        state.attempts.find((a) => a.id === attemptId),
        'attempt'
      )
      attempt.observations ??= []
      attempt.observations.push({
        evidenceId: required(test, 'test').id,
        file,
        planVersion: state.planVersion,
        status: failed
          ? 'failed'
          : required(cases, 'cases').every((c) => c.status === 'passed')
            ? 'passed'
            : 'incomplete',
        caseIds: cases?.map((c) => c.id),
      })
    }
  }
  if (test) {
    applyTest()
  }
  state.evidence.push(...reports)
  state.acceptance = acceptanceResults(acceptanceIds, reports)
  const failed = reports.find((r) => r.status !== 'passed' && r.status !== 'received')
  if (
    state.localCheckAt &&
    failed &&
    ['project_scripts', 'browser_test', 'build', 'node_test'].includes(failed.gateId)
  ) {
    return transition(state, { type: 'requestRevision', reason: 'PROJECT_INCOMPLETE' })
  }
  if (failed?.gateId === 'project_scripts') {
    if (!failed.failure) return transition(state, { type: 'requestRevision', reason: 'PROJECT_INCOMPLETE' })
    return repair(
      state,
      'project_scripts',
      testOwners(state, failed.failure.paths),
      failed.failure.summary,
      now
    )
  }
  if (failed?.gateId === 'build') {
    if (!failed.failure) return transition(state, { type: 'requestRevision', reason: 'BUILD_UNAVAILABLE' })
    return repair(state, 'build', testOwners(state, failed.failure.paths), failed.failure.summary, now)
  }
  if (failed && ['node_test', 'browser_test'].includes(failed.gateId) && state.policy.automation) {
    if (!failed.failure)
      return transition(state, {
        type: 'requestRevision',
        reason: failed.visual ? 'VISUAL_INCOMPLETE' : 'TEST_INCOMPLETE',
      })
    const reason =
      failed.visual?.status === 'failed' && !state.testResult?.layoutOnly ? 'visual' : failed.gateId
    return repair(state, reason, testOwners(state, failed.failure.paths), failed.failure.summary, now)
  }
  if (failed)
    return transition(state, {
      type: 'fail',
      reason: `CHECK_${failed.status.toUpperCase()}:${failed.gateId}`,
    })
  return transition(state, { type: 'verified' }, ctx)
}
