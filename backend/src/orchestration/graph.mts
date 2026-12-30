import { targetedOnly } from './acceptance.mts'
import { required } from '../required.mts'
import type { JobState, RecordedCall } from '../contracts.mjs'
import { includeExtras } from './reviewedChanges.mts'
import { reviewBatches } from './reviewBatches.mts'
import { integrate, integratedFiles } from './merge.mts'
import { checkpoint, pendingReceipts } from './recovery.mts'
import { transition } from './workflow.mts'

const done = (status: string) => status === 'succeeded' || status === 'skipped'

export function readyNodes(state: JobState) {
  return state.plan.nodes.filter(
    (n) =>
      state.nodeStates[n.id].status === 'pending' &&
      n.dependsOn.every((id) => done(state.nodeStates[id].status))
  )
}

function asDocuments(output: { files?: Record<string, string | null>; text?: string }) {
  if (!output.files) return { 'result.md': required(output.text, 'result') }
  const files: Record<string, string> = {}
  for (const [path, body] of Object.entries(output.files)) files[path] = required(body, path)
  return files
}
export function selectWinner(state: JobState, id: string) {
  const winner = state.plan.nodes.find((n) => n.id === id && n.competition)
  if (!winner || state.nodeStates[id].status !== 'succeeded' || !Object.hasOwn(state.outputs, id)) {
    throw Object.assign(Error('只能采纳已通过检查的候选'), { code: 'INVALID_WINNER', status: 409 })
  }
  state.winner = id
  for (const n of state.plan.nodes) {
    if (n.competition && n !== winner) state.nodeStates[n.id].status = 'skipped'
  }
  state.documents = asDocuments(state.outputs[id])
  state.decisions.push({
    kind: 'winner',
    nodeId: id,
    policy: required(winner.competition, 'winner.competition').policy,
  })
  return { ...state, status: 'running' }
}

// A review covers the whole integrated candidate, including outputs from earlier waves.
function assembleTeam(state: JobState) {
  const contributors = state.plan.nodes.filter((n) => n.role !== 'reviewer')
  if (!contributors.every((n) => state.nodeStates[n.id].status === 'succeeded')) return
  if (state.project?.shared) state.documents = integratedFiles(state, new Set(contributors.map((n) => n.id)))
  else if (state.project)
    state.documents = Object.assign(
      {},
      ...contributors.flatMap((n) => (n.writeScope.length ? [state.outputs[n.id].files] : []))
    )
  else {
    const final = contributors.filter((n) => !contributors.some((other) => other.dependsOn.includes(n.id)))
    state.documents = { 'result.md': final.map((n) => state.outputs[n.id].text).join('\n\n') }
  }
  includeExtras(state, state.documents)
}

// Run an already authorised snapshot test before spending a review call.
// Live scripts, browser comparison and manual testing retain their own gates.
export function needsReviewTest(state: JobState) {
  const { nodes } = state.plan
  return (
    state.workflow === 'independent_review' &&
    state.policy.automation &&
    state.project?.test &&
    !state.project.suite &&
    !state.project.live &&
    !state.project.engineering &&
    !state.project.pytest &&
    !state.project.projectTests &&
    !state.planning?.discovery &&
    !state.planning?.visual &&
    state.documents &&
    !state.testResult &&
    nodes.some((n) => n.role === 'reviewer') &&
    nodes.every((n) => state.nodeStates[n.id].status === (n.role === 'reviewer' ? 'pending' : 'succeeded'))
  )
}

// Complete a wave only after all its reservations have been reconciled.
export function advance(state: JobState) {
  if (state.status !== 'running' || state.invocations.some((c) => c.status === 'running')) return state
  if (state.blockedReason) return { ...state, status: 'blocked' }
  const { nodes } = state.plan
  if (nodes.some((n) => !n.competition && state.nodeStates[n.id].status === 'failed')) {
    return transition(state, { type: 'fail', reason: state.failureReason || 'AGENT_FAILED' })
  }
  const race = nodes.filter((n) => n.competition)
  if (race.length && !state.winner && race.every((n) => state.nodeStates[n.id].status !== 'pending')) {
    const valid = race.filter((n) => state.nodeStates[n.id].status === 'succeeded')
    if (!valid.length) return transition(state, { type: 'fail', reason: 'NO_VALID_CANDIDATE' })
    if (valid.length > 1 && required(race[0].competition, 'value').policy === 'all_then_select') {
      return { ...state, status: 'awaiting_selection' }
    }
    const first = state.firstCandidate ?? valid[0].id
    state = selectWinner(state, first)
  }
  if (state.plan.strategy === 'team') {
    const conflict = integrate(state)
    if (conflict) return conflict
    assembleTeam(state)
    if (state.planning?.batchReview && state.documents) {
      const groups = reviewBatches(state)
      if (!groups) return { ...state, status: 'blocked', blockedReason: 'INVALID_SOURCE' }
      state.reviewBatches = groups
    }
  }
  if (needsReviewTest(state)) return { ...state, status: 'testing' }
  if (!nodes.every((n) => done(state.nodeStates[n.id].status))) return state
  function matchesStatePlanStrategy() {
    return (
      state.plan.strategy !== 'team' &&
      (!state.documents || (state.project && state.workflow !== 'independent_review'))
    )
  }
  function applyStatePlanStrategy() {
    const selected = nodes.filter((n) => state.nodeStates[n.id].status === 'succeeded')
    if (state.project) {
      state.documents = Object.assign({}, ...selected.map((n) => state.outputs[n.id].files))
    } else {
      const terminal = selected.filter((n) => !nodes.some((child) => child.dependsOn.includes(n.id)))
      state.documents = { 'result.md': terminal.map((n) => state.outputs[n.id].text).join('\n\n') }
    }
  }
  if (matchesStatePlanStrategy()) {
    applyStatePlanStrategy()
  }
  if (!targetedOnly(state) && state.project?.engineering && !state.buildResult && !state.project.test)
    return { ...state, status: 'testing' }
  if (state.project?.test && !state.testResult) {
    return { ...state, status: state.policy.automation ? 'testing' : 'awaiting_test' }
  }
  return transition(state, { type: 'verify' })
}

export function recordOutput(
  state: JobState,
  call: RecordedCall,
  result: { files?: Record<string, string | null>; summary?: string },
  hash: (value: unknown) => string
) {
  const output = result.files ? { files: result.files } : { text: result.summary }
  state.outputs = { ...state.outputs, [call.nodeId]: output }
  const node = state.plan.nodes.find((n) => n.id === call.nodeId)
  if (state.plan.strategy === 'team') {
    required(
      state.attempts.find((a) => a.id === call.attemptId),
      'find'
    ).resultHash = hash(output)
    if (!state.project?.shared) assembleTeam(state)
    return
  }
  if (required(node, 'node').competition) state.firstCandidate ??= required(node, 'node').id
  if (state.workflow === 'independent_review' || state.mode === 'single') {
    state.documents = asDocuments(output)
  }
  required(
    state.attempts.find((a) => a.id === call.attemptId),
    'find'
  ).resultHash = hash(
    state.workflow === 'independent_review' || state.mode === 'single' ? state.documents : output
  )
}

// A new process has no association with the previous provider handles.
export function interrupted(state: JobState, now: string) {
  if (state.status === 'reconnecting') return state
  for (const call of state.invocations) {
    if (!['running', 'pending', 'cancel_requested'].includes(call.status)) continue
    const started = Boolean(call.providerCallStartedAt)
    if (!started) {
      call.reason = 'INTENT_INTERRUPTED'
      call.endedAt = now
    }
    call.status = started ? 'unknown' : 'cancelled'
    const op = state.operations?.find((o: { id: string }) => o.id === call.id)
    if (op)
      Object.assign(op, { status: call.status, reason: started ? 'EXTERNAL_OUTCOME_UNKNOWN' : call.reason })
    call.providerCallState = started ? 'unknown' : 'definitely_not_executed'
    required(
      state.attempts.find((a) => a.id === call.attemptId),
      'find'
    ).status = call.status
    state.nodeStates[call.nodeId].status = started ? 'blocked' : 'pending'
    for (const r of state.reservations.filter(
      (h: { invocationId: string; status: string }) => h.invocationId === call.id && h.status === 'held'
    )) {
      r.status = started ? 'pending_settlement' : 'released'
      if (started) r.resolveBy = new Date(Date.parse(now) + 86_400_000).toISOString()
      else r.releasedAt = now
    }
    if (started) continue
    for (const lease of state.executionLeases.filter(
      (l: { invocationId: string }) => l.invocationId === call.id
    )) {
      Object.assign(lease, { status: 'released', releasedAt: now })
    }
  }
  if (state.status === 'cancelling') return transition(state, { type: 'cancelProgress' })
  if (pendingReceipts(state).length)
    return { ...state, status: 'blocked', blockedReason: 'EXTERNAL_OUTCOME_UNKNOWN' }
  if (state.status === 'paused') return state
  if (state.blockedReason) return { ...state, status: 'blocked' }
  if (state.status === 'testing' && state.project?.test && (!state.project?.suite || state.project.live))
    return { ...state, status: 'awaiting_test' }
  return checkpoint(state, state.status, 'restart', now)
}
