import type { CaseItem, JobState, RuntimeMember } from '../contracts.mjs'
import { integrate, integratedFiles } from './merge.mts'
import { countedCalls } from './recovery.mts'
import { includeExtras } from './reviewedChanges.mts'
import { assignedTo, handoff } from './scheduler.mts'
import { transition } from './workflow.mts'

// A relay's final writer owns the integrated file. A race keeps only the chosen lane.
export function testOwners(state: JobState, paths: string[]) {
  const owners = new Map<string, string>()
  for (const node of state.plan.nodes) {
    if (state.nodeStates[node.id].status !== 'succeeded') continue
    for (const file of node.writeScope) owners.set(file, node.id)
  }
  const contributors = (file: string) => {
    const g = state.project?.shared?.find((g) => g.file === file)
    return g && !g.resolver
      ? g.writers.filter((id) => state.nodeStates[id].status === 'succeeded')
      : [owners.get(file)].filter((id) => id !== undefined)
  }
  const matched = paths.flatMap(contributors)
  return [...new Set(matched.length ? matched : [...owners.keys()].flatMap(contributors))]
}

// Execution revisions stay inside the approved contract. File contents already
// live in persisted attempts; save references, not another copy of the tree.
export function logRevision(
  s: JobState,
  kind: string,
  reason: string,
  rerun: string[],
  feedback: string | undefined,
  at: string,
  point?: { attempts: unknown; round: number }
) {
  if (s.mode !== 'smart') return
  const kept = (s.plan?.nodes ?? [])
    .filter((n) => !rerun.includes(n.id) && s.nodeStates[n.id].status === 'succeeded')
    .map((n) => n.id)
  s.revisionHistory ??= []
  s.revisionHistory.push({
    kind,
    reason,
    rerun,
    kept,
    feedback: feedback?.slice(0, 800),
    at,
    planVersion: s.planVersion,
    checkpoint: point?.attempts,
    checkpointRound: point?.round,
  })
}

function candidatePoint(s: JobState, reason: string, nodeIds: string[], feedback: string, round: number) {
  if (!s.documents || !s.subjectHash || ['syntax', 'submission'].includes(reason)) return
  const attempts: Record<string, string> = {}
  for (const n of s.plan.nodes) {
    if (!n.writeScope.length || s.nodeStates[n.id].status === 'skipped') continue
    const id = s.nodeStates[n.id].currentAttemptId
    if (!id || !s.attempts.some((a) => a.id === id && a.files && a.status === 'succeeded')) return
    attempts[n.id] = id
  }
  if (!Object.keys(attempts).length) return
  return {
    planVersion: s.planVersion,
    round,
    reason,
    nodeIds,
    feedback,
    attempts,
    passed: (s.testResult?.cases ?? s.testResult?.observed ?? [])
      .filter((c: { status: string }) => c.status === 'passed')
      .map((c: { id: string }) => c.id),
  }
}

function regressionPoint(s: JobState, reason: string) {
  const p = s.repairCheckpoint
  if (!p || p.planVersion !== s.planVersion) return
  const stage: Record<string, number> = {
    merge: 0,
    submission: 0,
    syntax: 0,
    review: 1,
    build: 2,
    project_scripts: 2,
    node_test: 3,
    browser_test: 3,
    visual: 4,
  }
  const newFailure = (s.testResult?.cases ?? s.testResult?.observed)?.some(
    (c: { status: string; id: string }) => c.status === 'failed' && p.passed.includes(c.id)
  )
  if (!newFailure && !(stage[reason] < stage[p.reason])) return
  const files: Record<string, Record<string, string | null>> = {}
  for (const [id, attemptId] of Object.entries(p.attempts)) {
    const saved = s.attempts.find(
      (a) => a.id === attemptId && a.nodeId === id && a.files && a.status === 'succeeded'
    )
    if (!saved?.files) return
    files[id] = saved.files
  }
  return { ...p, files }
}

function restorePoint(s: JobState, p: NonNullable<ReturnType<typeof regressionPoint>>) {
  for (const [id, contents] of Object.entries(p.files)) {
    s.outputs[id] = { files: contents }
    s.nodeStates[id] = { status: 'succeeded', currentAttemptId: p.attempts[id] }
    if (s.workspaces) delete s.workspaces[id]
  }
  if (s.project?.shared) {
    integrate(s)
    s.documents = integratedFiles(s, new Set(Object.keys(p.files)))
  } else s.documents = Object.assign({}, ...s.plan.nodes.map((n) => p.files[n.id]))
  includeExtras(s, s.documents)
}

// Never split an encoded character while limiting error context to the last 4 KiB.
export function feedbackTail(text: string) {
  const bytes = Buffer.from(text)
  let offset = Math.max(0, bytes.length - 4096)
  while ((bytes[offset] & 0xc0) === 0x80) offset++
  return bytes.toString('utf8', offset)
}

const unsettled = (state: JobState) =>
  state.invocations.some(
    (c) =>
      ['pending', 'running', 'cancel_requested', 'unknown'].includes(c.status) ||
      c.providerCallState === 'unknown'
  )

// An escalation is a new planning request, never another execution of the failed call.
// Only the task owner may approve the resulting plan or expand any write scope.
export function escalateRecovery(
  state: JobState,
  reason: string,
  ids: string[],
  feedback: string,
  now: string
) {
  if (
    state.mode !== 'smart' ||
    (state.decisionTier !== 'L0' && state.decisionTier !== 'L1') ||
    state.recoveryPlan ||
    state.blockedReason ||
    !['running', 'verifying'].includes(state.status) ||
    !state.planning ||
    !state.plan ||
    !ids.length ||
    unsettled(state) ||
    state.policy.approval.plan !== 'required' ||
    state.policy.approval.merge !== 'required' ||
    state.plan.strategy === 'race' ||
    (state.replans ?? []).filter((r) => r.reason !== 'USER_AMENDMENT').length >= 2
  )
    return
  const affected = new Set(ids)
  const rerun: string[] = [],
    kept: string[] = []
  for (const n of state.plan.nodes) {
    if (
      state.nodeStates[n.id].status !== 'succeeded' ||
      affected.has(n.id) ||
      n.dependsOn.some((id) => affected.has(id))
    ) {
      affected.add(n.id)
      rerun.push(n.id)
    } else kept.push(n.id)
  }
  const { maxCalls, maxWallMs } = state.policy.budgets
  if (
    !rerun.length ||
    countedCalls(state.invocations) + 1 + rerun.length + Number(!!state.planning.visual) > maxCalls ||
    (state.startedAt && Date.parse(now) - Date.parse(state.startedAt) >= maxWallMs)
  ) {
    return transition(
      {
        ...state,
        budgetReason:
          state.startedAt && Date.parse(now) - Date.parse(state.startedAt) >= maxWallMs
            ? 'TIME_LIMIT'
            : 'CALL_LIMIT',
      },
      { type: 'requestRevision', reason: 'BUDGET_EXCEEDED' }
    )
  }
  const note = feedbackTail(feedback)
  logRevision(state, 'escalation', reason, rerun, note, now)
  state.recoveryPlan = { reason, rerun, kept, feedback: note }
  state.decisionTier = 'L2'
  state.verificationTier = 'V2'
  for (const id of rerun) state.nodeStates[id].repairStage = 'R3_ESCALATED'
  state.nodeStates.planning = { status: 'pending' }
  state.failureReason = undefined
  state.status = 'planning'
  return state
}

function repairPolicy(state: JobState, reason: string, tiered: boolean) {
  const round = (state.repairs?.length ?? 0) + 1
  const common = state.policy.automation?.maxReworks ?? (state.project?.engineering || tiered ? 2 : 0)
  // Spend restricted rounds first so later functional regressions can still use general rounds.
  function matchesEligible() {
    return (
      state.planning?.visual &&
      ((reason === 'visual' && state.testResult?.visual?.status === 'failed') ||
        (reason === 'browser_test' && state.testResult?.presentationFailure))
    )
  }
  const eligible = matchesEligible()
  const reserved = state.policy.automation?.visualReserve ?? 0
  const used = (state.repairs ?? []).filter((r) => r.visualReserve).length
  const dedicated = eligible && used < reserved
  const limit = common + (eligible ? reserved : used)
  return { round, common, dedicated, limit }
}

// Reuse the approved graph, assignments and budget. Reviewers must see every new version.
export function repair(
  state: JobState,
  reason: string,
  nodeIds: string[],
  feedback: string,
  now: string,
  pool?: () => RuntimeMember[]
) {
  const tiered = state.mode === 'smart' && !!state.decisionTier && state.plan.strategy !== 'race'
  if (tiered && (state.blockedReason || unsettled(state))) return state
  if (tiered) feedback = feedbackTail(feedback)

  const { round, common, dedicated, limit } = repairPolicy(state, reason, tiered)
  if (!nodeIds.length) return transition(state, { type: 'requestRevision', reason: 'REWORK_LIMIT' })
  // Roll back only candidate outputs, never the live workspace, receipts or budget.
  const canRestore = state.mode === 'smart' && state.project && state.plan.strategy !== 'race'
  const rolledBack = canRestore && regressionPoint(state, reason)
  if (rolledBack) {
    nodeIds = rolledBack.nodeIds
    feedback = `已回到上次候选。仍需解决：${rolledBack.feedback}。避免重现本次回归：${feedback}`
    if (tiered) feedback = feedbackTail(feedback)
  }
  if (reason === 'syntax') state.syntaxIssue = feedback
  const targets = new Set<string>(nodeIds)
  for (const node of state.plan.nodes) {
    if (node.dependsOn.some((id) => targets.has(id))) targets.add(node.id)
  }
  const pending = state.plan.nodes.filter(
    (n) => targets.has(n.id) || state.nodeStates[n.id].status === 'pending'
  )
  const exhausted =
    countedCalls(state.invocations) + pending.length + Number(!!state.planning?.visual) >
      state.policy.budgets.maxCalls ||
    Date.parse(now) - Date.parse(state.startedAt ?? '') >= state.policy.budgets.maxWallMs
  function applyRoundLimitExhausted() {
    if (rolledBack) {
      restorePoint(state, rolledBack)
      state.pendingRollback = { rerun: [...targets], feedback }
      logRevision(state, 'rollback', reason, [...targets], feedback, now, rolledBack)
      for (const report of state.evidence) report.validity = 'superseded'
      for (const criterion of state.acceptance)
        Object.assign(criterion, { status: 'pending', evidenceIds: [] })
      state.testResult = state.buildResult = state.projectRun = state.subjectHash = undefined
    }
    if (exhausted && round <= limit)
      state.budgetReason =
        Date.parse(now) - Date.parse(state.startedAt ?? '') >= state.policy.budgets.maxWallMs
          ? 'TIME_LIMIT'
          : 'CALL_LIMIT'
    return transition(state, {
      type: 'requestRevision',
      reason: exhausted && round <= limit ? 'BUDGET_EXCEEDED' : 'REWORK_LIMIT',
    })
  }
  const incremental =
    tiered &&
    ['syntax', 'submission', 'node_test', 'browser_test', 'project_scripts', 'build'].includes(reason)
  const handedOff = new Set<string>()
  function checkLimits() {
    if (incremental && !exhausted && common > 0 && !rolledBack) {
      if (nodeIds.some((id) => state.nodeStates[id]?.repairStage === 'R2_HANDOFF')) {
        return escalateRecovery(state, reason, nodeIds, feedback, now) ?? applyRoundLimitExhausted()
      }
      const spent = nodeIds.filter((id) => (state.nodeStates[id]?.inPlaceRepairs ?? 0) >= 2)
      if (state.policy.automation && round > limit) return applyRoundLimitExhausted()
      if (spent.length && pool) {
        // Resolve the approved alternatives together; a partial switch would
        // leave a parallel graph in a different state from its revision log.
        const tentative = {
          ...state,
          status: 'running',
          nodeStates: { ...state.nodeStates },
          handoffs: { ...state.handoffs },
        }
        const candidates = pool()
        for (const id of spent) {
          const node = state.plan.nodes.find((n) => n.id === id)
          if (!node || !handoff(tentative, node, assignedTo(state, node), 'R1_EXHAUSTED', candidates, now))
            return applyRoundLimitExhausted()
          handedOff.add(id)
        }
        state.handoffs = tentative.handoffs
      }
      if (spent.length !== handedOff.size) return applyRoundLimitExhausted()
    }
    if ((round > limit && !handedOff.size) || exhausted) {
      return applyRoundLimitExhausted()
    }
  }
  const stopped = checkLimits()
  if (stopped) return stopped

  const attemptIds = [...targets].map((id) => state.nodeStates[id].currentAttemptId).filter(Boolean)
  if (rolledBack) restorePoint(state, rolledBack)
  if (canRestore && !rolledBack)
    state.repairCheckpoint = candidatePoint(state, reason, nodeIds, feedback, round)
  logRevision(
    state,
    rolledBack ? 'rollback' : handedOff.size ? 'handoff' : 'repair',
    reason,
    [...targets],
    feedback,
    now,
    state.repairCheckpoint
  )
  state.repairs ??= []
  state.repairs.push({
    round,
    reason,
    ...(dedicated && { visualReserve: true }),
    owners: [...nodeIds],
    nodeIds: [...targets],
    feedback,
    at: now,
    subjectHash: state.subjectHash,
    ...(rolledBack && { rollbackRound: rolledBack.round }),
    attemptIds,
  })
  function resetSteps() {
    for (const id of targets) {
      const previous = state.nodeStates[id]
      const owner = incremental && nodeIds.includes(id)
      const stage = handedOff.has(id)
        ? 'R2_HANDOFF'
        : previous.repairStage === 'R3_ESCALATED'
          ? previous.repairStage
          : owner
            ? 'R1_INPLACE'
            : previous.repairStage
      state.nodeStates[id] = {
        status: 'pending',
        repairRound: round,
        ...(tiered && {
          repairStage: stage ?? 'none',
          inPlaceRepairs: (previous.inPlaceRepairs ?? 0) + Number(owner && !handedOff.has(id)),
        }),
      }
      if (state.workspaces) delete state.workspaces[id]
    }
  }
  resetSteps()
  if (state.planning?.visual) delete state.nodeStates['visual-check']
  for (const report of state.evidence) report.validity = 'superseded'
  for (const criterion of state.acceptance) Object.assign(criterion, { status: 'pending', evidenceIds: [] })
  return {
    ...state,
    status: state.status === 'paused' ? 'paused' : 'running',
    failureReason: undefined,
    subjectHash: undefined,
    buildResult: undefined,
    projectRun: undefined,
    localCheckAt: undefined,
    testResult: undefined,
    syntaxIssue: undefined,
  }
}

// Extract only failed TAP cases and short assertion fields. Keep the stack and console local.
export function testFailure(log: string, files: string[], generated?: CaseItem[]) {
  const failures = []
  const paths = new Set<string>()
  const cases = log
    .replaceAll('\\', '/')
    .matchAll(/^\s*not ok \d+ - (.+)\r?\n\s*---\r?\n([\s\S]*?)^\s*\.\.\.\s*$/gm)
  for (const [, title, block] of cases) {
    const item = generated?.find((c) => c.id === title)
    if (item) paths.add(item.file)
    else {
      const names = title.split(/[\s()[\]{}:,'"，。]+/)
      const exact = files.filter(
        (file) =>
          (title.includes(file) && file.includes('/')) || names.includes(file) || block.includes(`${file}:`)
      )
      if (exact.length) for (const file of exact) paths.add(file)
      else {
        // A short test label is useful only when it names one unique writer path.
        const short = files.filter((file) => names.includes(file.split('/').at(-1) ?? ''))
        if (short.length === 1) paths.add(short[0])
      }
    }
    const fields = Object.fromEntries(
      [...block.matchAll(/^\s+(expected|actual|error|code): (.+)$/gm)]
        .filter(([, , value]) => !/^[|>][-+]?$/.test(value))
        .map(([, key, value]) => [key, value.slice(0, 140)])
    )
    const detail =
      fields.expected && fields.actual
        ? `预期 ${fields.expected}，实际 ${fields.actual}`
        : fields.error || fields.code
    const label = item ? `${item.file} · ${item.title}` : title.slice(0, 160)
    const example =
      item &&
      item.kind +
        ' ' +
        JSON.stringify(item.input).slice(0, 160) +
        ' → ' +
        JSON.stringify(item.expected).slice(0, 160)
    failures.push([label, example, detail].filter(Boolean).join(' · '))
  }
  return {
    paths: [...paths],
    summary: failures.join('\n').slice(0, 800) || '本地测试未通过，请重新核对需求和接口。',
  }
}
