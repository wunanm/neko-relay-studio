import type { JobRecord, JobState, RuntimeMember } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { required } from '../required.mts'
import { writeTargets } from './incremental.mts'
import { planDigest } from './planner.mts'
import { changedFiles, snapshot, templateNodes } from './project.mts'
import { countedCalls } from './recovery.mts'
import { logRevision, testOwners } from './repair.mts'
import {
  assignedTo,
  assignPlan,
  chooseRecoveryReviewer,
  planningPool,
  replacement,
  unavailable,
} from './scheduler.mts'
import { planningMinimum } from './team.mts'
import { transition } from './workflow.mts'

function conflict(code: string, message: string): never {
  throw Object.assign(Error(message), { status: 409, code })
}

// R3 asks for a patch to unfinished work. Permissions, roles, budgets and acceptance
// criteria have no representation in the patch and are inherited from the approved plan.
export const recoverySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['why', 'steps'],
  properties: {
    why: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'goal'],
        properties: { id: { type: 'string' }, goal: { type: 'string' } },
      },
    },
  },
}

export function recoveryPrompt(task: JobRecord) {
  const s = task.orchestration
  const hint = required(s.recoveryPlan, 'recoveryPlan')
  return [
    '仅为未完成的步骤增量重排。保留已成功的工作、依赖、职责和验收标准。',
    '按原顺序逐项给出修订目标，解决故障并遵守每步的文件范围。新增路径需要另行申请，不能直接写入。',
    '仅输出 JSON {"why":"调整原因","steps":[{"id":"原步骤 ID","goal":"修订目标"}]}。以下是需求与数据。',
    JSON.stringify({
      requirement: task.command,
      failure: hint.reason,
      feedback: hint.feedback,
      kept: hint.kept,
      steps: s.plan.nodes
        .filter((n) => hint.rerun.includes(n.id))
        .map(({ id, goal, dependsOn, writeScope, role }) => ({ id, goal, dependsOn, writeScope, role })),
    }),
  ].join('\n')
}

function recoveryPatch(text: string, rerun: string[]) {
  if (text.length > 64000) throw Error('oversized patch')
  const decoded: unknown = JSON.parse(text)
  const exact = (v: unknown, keys: string[]): v is Record<string, unknown> =>
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.hasOwn(v, k))
  const short = (v: unknown): v is string =>
    typeof v === 'string' && !!v.trim() && v.length <= 2000 && v.isWellFormed() && !v.includes('\0')
  if (
    !exact(decoded, ['why', 'steps']) ||
    !short(decoded.why) ||
    !Array.isArray(decoded.steps) ||
    decoded.steps.length !== rerun.length
  )
    throw Error('bad patch')
  const goals = new Map<string, string>()
  for (const [i, step] of decoded.steps.entries()) {
    if (!exact(step, ['id', 'goal']) || step.id !== rerun[i] || !short(step.goal)) throw Error('bad step')
    goals.set(rerun[i], step.goal)
  }
  return { why: decoded.why, goals }
}

export function finishRecovery(
  state: JobState,
  call: import('../contracts.mjs').RecordedCall,
  text: string,
  agents: RuntimeMember[],
  hash: (value: unknown) => string,
  now: string
) {
  try {
    const recovery = required(state.recoveryPlan, 'recoveryPlan')
    if (
      state.status !== 'planning' ||
      state.decisionTier !== 'L2' ||
      state.planHash !== planDigest(state, hash) ||
      state.invocations.some((c) =>
        ['unknown', 'pending', 'running', 'cancel_requested'].includes(c.status)
      ) ||
      state.policy.approval.plan !== 'required' ||
      state.policy.approval.merge !== 'required'
    )
      throw Error('stale recovery')
    const { why, goals } = recoveryPatch(text, recovery.rerun)
    // Build the proposal on a private snapshot, with a fresh plan digest. A
    // malformed patch can never partially overwrite an approved assignment.
    const proposed = structuredClone(state)
    delete proposed.recoveryPlan
    proposed.planning.why = why
    const plan = structuredClone(proposed.plan)
    plan.decisionTier = 'L2'
    plan.verificationTier = 'V2'
    for (const node of plan.nodes) if (goals.has(node.id)) node.goal = goals.get(node.id)
    const rerun = [...recovery.rerun]
    if (!plan.nodes.some((n) => n.independenceRequired)) {
      const targets = plan.nodes.map((n) => n.id)
      const reviewer: import('../contracts.mjs').StepSpec = {
        id: 'review',
        role: 'reviewer',
        duty: 'reviewer',
        goal: '独立核对修订后的交付物与原始验收条件',
        dependsOn: targets,
        reviewTargets: targets,
        writeScope: [],
        independenceRequired: true,
        capabilities: ['text'],
        difficulty: 'medium',
        deliverables: ['review'],
        acceptanceIds: plan.acceptanceCriteria.map((c) => c.id),
        ...(state.planning.engineering && { slot: targets.length + 1 }),
      }
      const affordable =
        countedCalls(state.invocations) + rerun.length + 1 + Number(!!state.planning.visual) <=
        state.policy.budgets.maxCalls
      const choice =
        affordable && !targets.includes(reviewer.id) && chooseRecoveryReviewer(state, reviewer, agents)
      if (choice) {
        plan.nodes.push(reviewer)
        if (plan.strategy === 'single') plan.strategy = 'relay'
        proposed.assignments[reviewer.id] = choice.agentId
        proposed.decisions.push(choice)
        proposed.workflow = 'independent_review'
        rerun.push(reviewer.id)
      } else plan.assumptions.push('没有可用且已获授权的独立审查席位或预算。交付内容须人工核对。')
    }
    const hint = {
      reason: recovery.reason,
      kept: recovery.kept,
      rerun,
      changed: [],
      feedback: recovery.feedback,
    }
    const next = revise(proposed, { hint, plan }, hash, now)
    for (const id of rerun) next.nodeStates[id].repairStage = 'R3_ESCALATED'
    const receipt = required(
      next.invocations.find((c) => c.id === call.id),
      'recovery call'
    )
    receipt.resultHash = next.planHash
    return next
  } catch {
    call.validationError = 'INVALID_RECOVERY_PLAN'
    return { ...state, status: 'blocked', blockedReason: 'INVALID_RECOVERY_PLAN', recoveryPlan: undefined }
  }
}

// Only settled work may enter a new version. Never infer a failure from a missing receipt.
function problemStep(s: JobState) {
  if (!['blocked', 'failed', 'needs_revision'].includes(s.status)) return
  if (
    s.status === 'needs_revision' &&
    s.failureReason === 'REWORK_LIMIT' &&
    s.workflow === 'independent_review' &&
    s.documents &&
    s.testResult?.status === 'passed'
  ) {
    const last = s.invocations.at(-1),
      verdict = s.reviews?.at(-1)
    if (
      last?.kind === 'review' &&
      verdict?.invocationId === last.id &&
      !verdict.passed &&
      verdict.subjectHash === s.subjectHash
    )
      return last.nodeId
  }
  if (s.mode !== 'smart') {
    if (
      s.mode !== 'custom' ||
      s.workflow !== 'independent_review' ||
      !s.documents ||
      !['INVALID_REVIEW', 'OUTPUT_LIMIT', 'AGENT_FAILED', 'REVIEW_UNPROVEN'].includes(s.failureReason ?? '')
    )
      return
    return s.plan.nodes.find((n) => n.role === 'reviewer' && s.nodeStates[n.id].status === 'failed')?.id
  }
  const reason = s.blockedReason ?? s.failureReason
  const failed = s.plan.nodes.find((n) => s.nodeStates[n.id].status === 'failed')
  if (
    unavailable.has(reason ?? '') ||
    [
      'NO_ELIGIBLE_MEMBER',
      'NETWORK_UNAVAILABLE',
      'INVALID_FILE_BLOCKS',
      'INVALID_SYNTAX',
      'INVALID_REVIEW',
      'REVIEW_UNPROVEN',
      'AGENT_FAILED',
      'OUTPUT_LIMIT',
      'TOOL_LIMIT',
    ].includes(reason ?? '')
  ) {
    return failed?.id ?? s.blockedNodeId
  }
  if (reason === 'REWORK_LIMIT') {
    if (s.pendingRollback) return s.pendingRollback.rerun[0]
    if (s.projectRun?.failure) return testOwners(s, s.projectRun.failure.paths)[0]
    if (s.testResult?.failure) return testOwners(s, s.testResult.failure.paths)[0]
    return (
      failed?.id ??
      (s.reviews?.at(-1)?.passed === false
        ? (s.plan.nodes.find((n) => n.writeScope.length) ?? s.plan.nodes[0]).id
        : undefined)
    )
  }
}

// Plan templates are topologically ordered. A changed reference is shared by all writers.
// Changing just the local test leaves the entire implementation intact.
export type ReplanHint = {
  reason: string
  changed: string[]
  rerun: string[]
  kept: string[]
  limit?: string
  renewal?: { resetClock: boolean; maxCalls: number; maxWallMs: number }
  rebuildPlan?: boolean
  reviewOnly?: boolean
  strategy?: string
  previousStrategy?: string
  replace?: string
  from?: string
  to?: string
  feedback?: string
  automatic?: boolean
  previousCommand?: string
  beforeSnapshot?: boolean
  maxCalls?: number
  previousMaxCalls?: number
}

export async function inspectReplan(
  task: JobRecord,
  options: { includeOutputs?: string[]; protectedPaths: string[] },
  includeSources = false
): Promise<{ hint: ReplanHint; sources?: object } | undefined> {
  const s = task.orchestration
  if (s.invocations.some((c) => ['unknown', 'running', 'pending', 'cancel_requested'].includes(c.status)))
    return
  if (!s.plan) {
    if (
      s.mode !== 'smart' ||
      s.status !== 'blocked' ||
      !s.planning ||
      ![
        'INVALID_TEST_CASE',
        'VISUAL_CASE_REQUIRED',
        'INVALID_PLAN_JSON',
        'INVALID_PLAN',
        'INVALID_STEP_COUNT',
      ].includes(s.blockedReason ?? '')
    )
      return
    const { maxCalls, maxWallMs } = s.policy.budgets
    const remaining = maxCalls - countedCalls(s.invocations)
    const resetClock = !!s.startedAt && Date.now() - Date.parse(s.startedAt) >= maxWallMs
    return {
      hint: {
        rebuildPlan: true,
        reason: required(s.blockedReason, 'blockedReason'),
        changed: [],
        rerun: ['planning'],
        kept: [],
        renewal: resetClock ? { resetClock, maxCalls, maxWallMs } : undefined,
        limit:
          remaining < planningMinimum(s.planning.team) + Number(!!s.planning.visual)
            ? 'BUDGET_EXCEEDED'
            : undefined,
      },
    }
  }
  const reason = s.blockedReason ?? s.failureReason
  const resumeBudget =
    s.mode === 'smart' &&
    s.project?.baseline &&
    reason === 'BUDGET_EXCEEDED' &&
    ['needs_revision', 'blocked'].includes(s.status)
  const replace = problemStep(s)
  const files =
    s.project?.baseline &&
    (['paused', 'awaiting_test', 'awaiting_merge_approval', 'awaiting_approval'].includes(s.status) ||
      (s.status === 'blocked' &&
        ['WORKSPACE_CHANGED', 'RECEIPT_CONFIRMED', 'MERGE_CONFLICT'].includes(s.blockedReason ?? '')))
  if (!files && !replace && !resumeBudget) return
  const sources = includeSources && s.project ? await snapshot(task, options) : undefined
  const changed = sources
    ? Object.keys(sources.baseline).filter((f) => sources.baseline[f] !== s.project.baseline[f])
    : s.project
      ? await changedFiles(
          task,
          options,
          s.status === 'awaiting_merge_approval' && s.documents
            ? new Set(writeTargets(s).map((t) => t.file))
            : undefined
        )
      : []
  if (!changed.length && !replace && !resumeBudget && s.blockedReason !== 'WORKSPACE_CHANGED') return
  const hint = makeHint(s, changed, replace, resumeBudget)
  if (hint) return { hint, sources }
}

function replacementReason(replace: string | undefined, resumeBudget: boolean, reason?: string) {
  return replace || resumeBudget ? (reason ?? 'WORKSPACE_CHANGED') : 'WORKSPACE_CHANGED'
}
function makeHint(
  s: JobState,
  changed: string[],
  replace: string | undefined,
  resumeBudget: boolean
): ReplanHint | undefined {
  const reason = s.blockedReason ?? s.failureReason
  // A native member may have read an unlisted file. A full-tree mismatch
  // without any selected path cannot be attributed to a narrower set.
  const all =
    changed.some((file) => s.project.references.includes(file)) ||
    (reason === 'WORKSPACE_CHANGED' && s.project?.nativeBase && !changed.length)
  const failedTests =
    (resumeBudget || s.failureReason === 'REWORK_LIMIT') &&
    (s.testResult?.failure ?? s.buildResult?.failure ?? s.projectRun?.failure)
  const affected = s.pendingRollback?.rerun ?? (failedTests ? testOwners(s, failedTests.paths) : [])
  // When a failed integration spans both writers, changing one member cannot
  // establish a shared contract. Add a budgeted design step before both writers.
  const coordinate =
    !resumeBudget && s.mode === 'smart' && s.plan.strategy === 'parallel_split' && affected.length > 1
  const kept: string[] = [],
    rerun = coordinate ? ['contract'] : []
  for (const n of s.plan.nodes) {
    const reset =
      all ||
      n.id === replace ||
      affected.includes(n.id) ||
      n.writeScope.some((f: string) => changed.includes(f)) ||
      n.dependsOn.some((id) => rerun.includes(id)) ||
      !['succeeded', 'skipped'].includes(s.nodeStates[n.id].status)
    ;(reset ? rerun : kept).push(n.id)
  }
  const { maxCalls, maxWallMs } = s.policy.budgets
  const required = countedCalls(s.invocations) + rerun.length + Number(!!s.planning?.visual)
  const resetClock = !!s.startedAt && Date.now() - Date.parse(s.startedAt) >= maxWallMs
  const exhausted = required > maxCalls || resetClock
  const reviewOnly =
    !!replace &&
    !changed.length &&
    rerun.length === 1 &&
    s.workflow === 'independent_review' &&
    s.plan.nodes.some((n) => n.role === 'reviewer' && n.id === replace)
  const renew =
    reviewOnly || resumeBudget || ['OUTPUT_LIMIT', 'TOOL_LIMIT', 'INVALID_FILE_BLOCKS'].includes(reason ?? '')
  // Never offer to increase the currency or token cap. A count/time change
  // creates a reviewable plan and cannot start a model call by itself.
  if (resumeBudget && (!exhausted || (!rerun.length && !s.testResult))) return
  // Time spent waiting for a person to reopen a stopped review can consume
  // nearly the whole original window. Offer a fresh clock only with explicit
  // plan approval. Do not grant any extra calls unless the old cap is spent.
  const renewal = reviewOnly
    ? { maxCalls: Math.max(maxCalls, required), maxWallMs, resetClock: true }
    : renew && exhausted
      ? { maxCalls: Math.max(maxCalls, required + 1), maxWallMs, resetClock }
      : undefined
  const hint = {
    ...(reviewOnly && { reviewOnly: true }),
    changed,
    kept,
    rerun,
    ...(coordinate ? { strategy: 'hybrid' } : { replace }),
    reason: replacementReason(replace, resumeBudget, reason),
    renewal,
    limit:
      s.replans?.filter((r) => r.reason !== 'USER_AMENDMENT').length >= 2
        ? 'REPLAN_LIMIT'
        : exhausted && !renewal
          ? 'BUDGET_EXCEEDED'
          : undefined,
  }
  return hint
}

// Prepare a proposal inside the same transaction as the stop. A changed cap
// always waits for a fresh plan approval and normal grant/baseline checks.
export function proposeContinuation(s: JobState, hash: (value: unknown) => string, now: string) {
  if (
    s.mode !== 'smart' ||
    !s.policy.automation ||
    !s.project?.baseline ||
    !s.plan ||
    !['blocked', 'needs_revision'].includes(s.status) ||
    (s.blockedReason ?? s.failureReason) !== 'BUDGET_EXCEEDED' ||
    s.invocations.some((c) => ['pending', 'running', 'unknown', 'cancel_requested'].includes(c.status)) ||
    planDigest(s, hash) !== s.planHash
  )
    return s
  const hint = makeHint(s, [], undefined, true)
  if (!hint?.renewal || hint.limit) return s
  hint.automatic = true
  hint.feedback =
    s.pendingRollback?.feedback ??
    s.testResult?.failure?.summary ??
    s.buildResult?.failure?.summary ??
    s.projectRun?.failure?.summary ??
    '继续未完成的工作，保留已通过的步骤并重新验收。'
  logRevision(s, 'proposal', hint.reason, hint.rerun, hint.feedback, now)
  return revise(s, { hint }, hash, now)
}

export async function prepareReplan(
  task: JobRecord,
  options: { includeOutputs?: string[]; protectedPaths: string[] },
  agents: RuntimeMember[],
  hash: (value: unknown) => string,
  withProfiles = (pool: RuntimeMember[]) => pool,
  reviewer: string | undefined = undefined
) {
  const s = task.orchestration
  const { hint, sources } = (await inspectReplan(task, options, true)) ?? {}
  if (!hint) conflict('INVALID_TRANSITION', '没有需要重排的步骤，请刷新任务。')
  if (hint.limit)
    conflict(
      hint.limit,
      hint.limit === 'REPLAN_LIMIT' ? '已调整两次，保留当前成果。' : '原任务剩余预算不足。'
    )
  if (hint.rebuildPlan) return { hint }
  if (planDigest(s, hash) !== s.planHash) conflict('ORCHESTRATION_CONFLICT', '计划已变化，请刷新。')
  if (hint.reviewOnly && (s.mode === 'custom' || reviewer || hint.reason === 'REWORK_LIMIT')) {
    const node = required(
      s.plan.nodes.find((n) => n.id === hint.replace),
      'node'
    )
    hint.from = assignedTo(s, node)
    hint.to = reviewer ?? hint.from
    if (hint.from === hint.to) return { hint, sources }
    const plan = structuredClone(s.plan)
    const step = required(
      plan.nodes.find((n) => n.id === hint.replace),
      'step'
    )
    step.selection = { ...step.selection, pinned: reviewer }
    return {
      hint,
      sources,
      plan,
      choice: {
        kind: 'assignment',
        nodeId: required(node, 'node').id,
        agentId: required(reviewer, 'reviewer'),
        reason: 'review_replacement',
      },
    }
  }
  if (reviewer) conflict('INVALID_TRANSITION', '仅能替换失败的独立审查人。')
  if (s.pendingRollback) {
    hint.feedback = s.pendingRollback.feedback
    return { hint, sources }
  }
  if (
    hint.reason === 'BUDGET_EXCEEDED' ||
    ['OUTPUT_LIMIT', 'TOOL_LIMIT', 'INVALID_FILE_BLOCKS'].includes(hint.reason)
  ) {
    hint.feedback =
      s.testResult?.failure?.summary ??
      s.buildResult?.failure?.summary ??
      s.projectRun?.failure?.summary ??
      '继续未完成的分工。逐个交付范围内的完整文件，避免重复读取。'
    return { hint, sources }
  }
  if (hint.strategy === 'hybrid') {
    const [left, right] = s.plan.nodes
    const [contract] = templateNodes('hybrid', left.writeScope, right.writeScope)
    const plan = {
      ...s.plan,
      strategy: 'hybrid',
      nodes: [contract, { ...left, dependsOn: ['contract'] }, { ...right, dependsOn: ['contract'] }],
    }
    const pool = await planningPool(
      s,
      agents.filter((a) => !a.metered && !a.priced)
    )
    let allocation: ReturnType<typeof assignPlan>
    try {
      allocation = assignPlan(plan, s, withProfiles(pool))
    } catch (e) {
      conflict(String(errorInfo(e).code), '当前候选无法同时完成接口设计与两项实现，原计划已保留。')
    }
    hint.feedback = required(s.testResult?.failure, 'failure').summary
    hint.previousStrategy = s.plan.strategy
    return { hint, sources, plan, allocation }
  }
  let choice: ReturnType<typeof replacement>
  if (hint.replace) {
    const node = required(
      s.plan.nodes.find((n) => n.id === hint.replace),
      'node'
    )
    const pool = await planningPool(
      s,
      agents.filter((a) => !a.metered && !a.priced)
    )
    choice = replacement(s, node, hint.reason, withProfiles(pool))
    if (!choice) conflict('NO_ELIGIBLE_MEMBER', '原候选中没有其他符合分工的可用成员。已保留原计划。')
    hint.from = assignedTo(s, node)
    hint.to = choice.agentId
    hint.feedback = s.syntaxIssue ?? s.projectRun?.failure?.summary ?? s.testResult?.failure?.summary
  }
  return { hint, sources, choice }
}

// Persist a proposal only. Execution and final writes each require a fresh user decision.
export function revise(
  s: JobState,
  {
    hint,
    sources = undefined,
    choice = undefined,
    plan = s.plan,
    allocation = undefined,
  }: {
    hint: ReplanHint
    sources?: object
    choice?: { nodeId: string; agentId: string }
    plan?: JobState['plan']
    allocation?: ReturnType<typeof assignPlan>
  },
  hash: (value: unknown) => string,
  now: string
) {
  if (hint.rebuildPlan) {
    logRevision(s, 'planning', hint.reason, ['planning'], '按原需求和验收范围重新生成计划。', now)
    return {
      ...s,
      status: 'planning',
      blockedReason: undefined,
      checkpoint: undefined,
      ...(hint.renewal?.resetClock && { startedAt: undefined }),
      nodeStates: { planning: { status: 'pending' } },
      planning: { ...s.planning, repair: hint.reason, corrections: 2 },
    }
  }
  const revision = {
    ...hint,
    fromVersion: s.planVersion,
    previousHash: s.planHash,
    at: now,
    ...(s.pendingRollback && !hint.changed.length && { rollbackIds: hint.rerun }),
    previous: s.documents,
    previousPlan: s.plan,
    retainedAttempts: hint.kept.map((id) => s.nodeStates[id].currentAttemptId),
  }
  const policy = { ...s.policy }
  if (policy.automation && !hint.automatic) policy.automation = { ...policy.automation, autoDeliver: false }
  if (hint.renewal) policy.budgets = { ...s.policy.budgets, maxCalls: hint.renewal.maxCalls }
  function resolveProposed() {
    return {
      ...s,
      policy,
      plan,
      repairCheckpoint: undefined,
      pendingRollback: undefined,
      ...(hint.renewal?.resetClock && { startedAt: undefined }),
      status: 'planning',
      blockedReason: undefined,
      blockedNodeId: undefined,
      integration: undefined,
      mergePending: undefined,
      failureReason: undefined,
      checkpoint: undefined,
      resumeStatus: undefined,
      syntaxIssue: undefined,
      replans: [...(s.replans ?? []), revision],
      subjectHash: undefined,
      testResult: undefined,
      buildResult: undefined,
      projectRun: undefined,
      localCheckAt: undefined,
      workspaces: (choice || hint.renewal) && !hint.changed.length ? s.workspaces : undefined,
      project: s.project && { ...s.project, ...sources },
      documents: undefined,
      outputs: Object.fromEntries(Object.entries(s.outputs ?? {}).filter(([id]) => hint.kept.includes(id))),
    }
  }
  const proposed: Partial<JobState> = resolveProposed()
  function applyHintAutomaticRevision() {
    for (const id of hint.rerun)
      if (s.outputs?.[id]?.files) {
        proposed.outputs ??= {}
        proposed.outputs[id] = s.outputs[id]
      }
  }
  if ((hint.automatic || revision.rollbackIds) && !hint.changed.length) {
    applyHintAutomaticRevision()
  }
  if (
    !hint.rerun.length ||
    (s.workflow === 'independent_review' &&
      s.plan.nodes.filter((n) => n.role !== 'reviewer').every((n) => hint.kept.includes(n.id)))
  ) {
    proposed.documents = s.documents
  }
  if (s.plan.strategy === 'race' && hint.rerun.length) {
    proposed.winner = undefined
    proposed.firstCandidate = undefined
  }
  if (allocation) {
    proposed.assignments = allocation.assignments
    proposed.standby = allocation.standby
    proposed.handoffs = s.handoffs?.planning ? { planning: s.handoffs.planning } : {}
    proposed.decisions = [...s.decisions, ...allocation.decisions]
    proposed.planning = {
      ...s.planning,
      why: '两项实现的联合验收未通过。先统一接口与数据格式，再按原文件范围分别实现。',
    }
  }
  function applyChoice(choice: { nodeId: string; agentId: string }) {
    if (hint.reviewOnly && proposed.selection?.candidates) {
      proposed.selection = {
        ...proposed.selection,
        candidates: [...new Set([...proposed.selection.candidates, choice.agentId])],
      }
    }
    proposed.assignments = { ...s.assignments, [choice.nodeId]: choice.agentId }
    proposed.handoffs = { ...s.handoffs }
    delete proposed.handoffs[choice.nodeId]
    const slot = plan.nodes.find((n) => n.id === choice.nodeId)?.slot
    if (slot)
      for (const n of plan.nodes) {
        if (n.slot !== slot || hint.kept.includes(n.id)) continue
        proposed.assignments[n.id] = choice.agentId
        delete proposed.handoffs[n.id]
      }
    proposed.decisions = [...s.decisions, choice]
    // An old standby list can include the newly assigned peer.
    proposed.standby = undefined
  }
  if (choice) {
    applyChoice(choice)
  }
  const next = transition(
    proposed as JobState,
    { type: 'planReady', plan },
    {
      now,
      writeScopes: s.project?.files ?? [],
      planHash: planDigest(proposed as JobState, hash),
    }
  )
  for (const id of hint.kept) required(next, 'next').nodeStates[id] = s.nodeStates[id]
  function processNodeSNodeStates(id: string) {
    const node = s.nodeStates[id]
    if (node?.status === 'pending') required(next, 'next').nodeStates[id] = { ...node }
  }
  if (hint.automatic)
    for (const id of hint.rerun) {
      processNodeSNodeStates(id)
    }
  if (
    hint.replace &&
    !choice &&
    ['INVALID_REVIEW', 'REVIEW_UNPROVEN', 'OUTPUT_LIMIT', 'TOOL_LIMIT', 'INVALID_FILE_BLOCKS'].includes(
      hint.reason
    )
  )
    required(next, 'next').nodeStates[hint.replace].retryReason = hint.reason
  for (const e of required(next, 'next').evidence) {
    if (e.validity === 'valid')
      Object.assign(e, { validity: 'superseded', invalidatedAt: now, invalidationReason: 'replan' })
  }
  return next
}

// Changes from a discussion always create a reviewable plan. Preserve the workspace,
// existing test suite and authorization limits for money, tokens and files.
export function amendTask(
  task: JobRecord,
  input: { note: string; subjectHash?: string; scope?: string; maxCalls: number },
  hash: (value: unknown) => string,
  now: string,
  actor = 'local-user'
) {
  const s = task.orchestration
  const note = typeof input.note === 'string' && input.note.trim()
  if (!note || note.length > 4000) conflict('INVALID_NOTE', '补充需求应为 1 到 4000 字。')
  if (
    !s.plan ||
    ![
      'awaiting_approval',
      'awaiting_test',
      'needs_revision',
      'awaiting_merge_approval',
      'awaiting_selection',
    ].includes(s.status) ||
    s.invocations.some((c) => ['pending', 'running', 'cancel_requested', 'unknown'].includes(c.status))
  ) {
    conflict('INVALID_TRANSITION', '请在等待审批、测试、选稿或修改时补充需求。')
  }
  const delivery = s.status === 'awaiting_merge_approval'
  if (
    delivery &&
    (!s.documents ||
      hash(s.documents) !== s.subjectHash ||
      (input.subjectHash != null && input.subjectHash !== s.subjectHash))
  )
    conflict('ORCHESTRATION_CONFLICT', '交付已更新，请重新核对。')
  const nodes = s.plan.nodes
  // A user can narrow a text edit to the final writers. Never drop a required review.
  const local = input.scope === 'final'
  if (
    local &&
    (!delivery ||
      s.project ||
      s.plan.strategy === 'race' ||
      s.workflow === 'independent_review' ||
      nodes.some(
        (n) => n.role === 'reviewer' || s.nodeStates[n.id]?.status !== 'succeeded' || !s.outputs?.[n.id]
      ))
  )
    conflict('INVALID_TRANSITION', '此任务必须重新核对整份计划。')
  const kept = local
    ? nodes.filter((n) => nodes.some((child) => child.dependsOn.includes(n.id))).map((n) => n.id)
    : []
  const rerun = nodes.filter((n) => !kept.includes(n.id)).map((n) => n.id)
  const maxCalls = Math.max(s.policy.budgets.maxCalls, countedCalls(s.invocations) + rerun.length)
  if (input.maxCalls !== maxCalls) conflict('BUDGET_CHANGED', '请核对新计划的调用上限。')
  const hint = {
    reason: 'USER_AMENDMENT',
    feedback: note,
    previousCommand: task.command,
    beforeSnapshot: !!s.project && !s.project.baseline,
    changed: [],
    kept,
    rerun,
    maxCalls,
    previousMaxCalls: s.policy.budgets.maxCalls,
  }
  const policy = {
    ...s.policy,
    approval: { plan: 'required', merge: 'required' },
    budgets: { ...s.policy.budgets, maxCalls },
  }
  const next = revise({ ...s, policy, startedAt: undefined }, { hint }, hash, now)
  if (delivery)
    next.approvals = [
      ...s.approvals,
      {
        gate: 'merge',
        decision: 'request_changes',
        status: 'request_changes',
        planVersion: s.planVersion,
        subjectHash: s.subjectHash,
        approvedBy: actor,
        decidedAt: now,
        note,
      },
    ]
  task.command += `\n\n补充需求（v${next.planVersion}）\n${note}`
  return next
}
