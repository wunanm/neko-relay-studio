import type { JobState, RecordedCall } from '../../contracts.mjs'
import { reviewText } from '../project.mjs'
import { readReview } from '../review.mjs'
import { previousFeedback } from './promptBuilder.mjs'

export function reviewTargets(state: JobState) {
  return state.plan.nodes
    .filter((n) => n.role !== 'reviewer')
    .map((n) => state.nodeStates[n.id].currentAttemptId)
}

export function recordReview(
  state: JobState,
  call: RecordedCall,
  text: string,
  now: string,
  hash: (value: unknown) => string,
  probe?: Awaited<ReturnType<typeof import('../isolatedJs.mjs').reproduceReview>>
) {
  const verdict = readReview(
    text,
    reviewText(state),
    previousFeedback(state, call.nodeId),
    !!call.structuredReview
  )
  const review = {
    agentId: call.agentId,
    invocationId: call.id,
    attemptId: call.attemptId,
    authorAttemptId: reviewTargets(state)[0],
    authorAttemptIds: reviewTargets(state),
    subjectHash: call.targetHash,
    ...(state.testResult?.status === 'passed' && state.subjectHash === call.targetHash && { tested: true }),
    ...verdict,
    at: now,
    probe: undefined as typeof probe,
    objection: undefined as string | undefined,
    unproven: undefined as boolean | undefined,
  }
  if (review.tested && review.reason && !call.structuredReview) {
    review.probe = probe
    if (probe?.status === 'different') {
      review.reason = `${probe.issue}\n反例 ${review.reason}\n隔离复测实际结果：${probe.actual}`.slice(
        0,
        2400
      )
    } else {
      review.objection = review.reason.slice(0, 1200)
      review.unproven = true
      delete review.reason
    }
  }
  state.reviews ??= []
  state.reviews.push(review)
  if (call.targetHash !== hash(state.documents)) return 'REVIEW_TARGET_CHANGED'
  if (review.passed || review.reason) {
    for (const attempt of state.attempts)
      if (review.authorAttemptIds.includes(attempt.id))
        attempt.review = { invocationId: call.id, passed: review.passed, subjectHash: call.targetHash }
  }
  if (review.passed) return
  if (!review.reason) {
    state.nodeStates[call.nodeId].status = 'failed'
    return review.unproven ? 'REVIEW_UNPROVEN' : 'INVALID_REVIEW'
  }
  if (state.policy.automation || state.project?.engineering) return 'REPAIR_REVIEW'
  if (state.plan.strategy !== 'review_loop' || state.reviews.length > 1) return 'REVIEW_REJECTED'
  state.nodeStates.respond = { status: 'pending' }
  state.nodeStates.review = { status: 'pending' }
}

// This slice integrates the response as an immutable, task-local document.
export function documentContext(state: JobState, hash: (value: unknown) => string) {
  const suite = state.project?.suite ?? state.project?.pytest ?? state.project?.projectTests
  return {
    subjectHash: hash(state.documents),
    acceptanceDefHash: hash(
      suite
        ? {
            criteria: state.plan.acceptanceCriteria,
            acceptance: state.planning.acceptance,
            testHash: suite.hash,
          }
        : state.plan.acceptanceCriteria
    ),
  }
}
