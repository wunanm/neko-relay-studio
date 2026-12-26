import type { JobState, CaseItem } from '../contracts.mjs'
import { includeExtras } from './reviewedChanges.mjs'
import { integratedFiles, integrate } from './merge.mjs'
import { countedCalls } from './recovery.mjs'
import { transition } from './workflow.mjs'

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

// Reuse the approved graph, assignments and budget. Reviewers must see every new version.
export function repair(state: JobState, reason: string, nodeIds: string[], feedback: string, now: string) {
  const round = (state.repairs?.length ?? 0) + 1
  if (reason === 'syntax') state.syntaxIssue = feedback
  const common = state.policy.automation?.maxReworks ?? (state.project?.engineering ? 2 : 0)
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
  if (!nodeIds.length) return transition(state, { type: 'requestRevision', reason: 'REWORK_LIMIT' })
  // Roll back only candidate outputs, never the live workspace, receipts or budget.
  const canRestore = state.mode === 'smart' && state.project && state.plan.strategy !== 'race'
  const rolledBack = canRestore && regressionPoint(state, reason)
  if (rolledBack) {
    nodeIds = rolledBack.nodeIds
    feedback = `已回到上次候选。仍需解决：${rolledBack.feedback}。避免重现本次回归：${feedback}`
  }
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
    return transition(state, {
      type: 'requestRevision',
      reason: round > limit ? 'REWORK_LIMIT' : 'BUDGET_EXCEEDED',
    })
  }
  if (round > limit || exhausted) {
    return applyRoundLimitExhausted()
  }

  const attemptIds = [...targets].map((id) => state.nodeStates[id].currentAttemptId).filter(Boolean)
  if (rolledBack) restorePoint(state, rolledBack)
  if (canRestore && !rolledBack)
    state.repairCheckpoint = candidatePoint(state, reason, nodeIds, feedback, round)
  logRevision(
    state,
    rolledBack ? 'rollback' : 'repair',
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
  for (const id of targets) {
    state.nodeStates[id] = { status: 'pending', repairRound: round }
    if (state.workspaces) delete state.workspaces[id]
  }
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
