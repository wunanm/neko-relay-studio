import type { DraftInput, JobRecord, JobState, RuntimeMember, SqlStore } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { usesProjectTests } from './adapterCatalog.mts'
import { validRates } from './ledger.mts'
import { conversationConsent } from './localReview.mts'
import { hasMemberConsent } from './memberConsent.mts'
import { planDigest } from './planner.mts'
import { countedCalls } from './recovery.mts'
import { changeGrant, fail, hash } from './taskDefinition.mts'
import { transition } from './workflow.mts'

// This capability only travels down the original desktop dispatch. Recovery,
// command replay, and a later dispatch cannot reconstitute it from SQLite.
type LaunchPreview = Readonly<{ channelId: string; channelRevision?: number; binding?: string }>
export type FirstPlan = {
  prepare: (draft: JobRecord, preview?: LaunchPreview) => Promise<void>
  approve: (draft: JobRecord, now: string, db: SqlStore) => JobState
}

// A private checkout alone does not sandbox project scripts and native test executables.
// MCP queries are additionally pinned and rechecked against the host's read-only registry.
export function checkLaunch(input: Partial<DraftInput> & { launch?: string }, actor: string) {
  if (input.launch === undefined) return
  if (actor !== 'desktop' || input.launch !== 'first-plan')
    fail(403, 'DESKTOP_LAUNCH', '请在桌面端发起任务。')
  const p = input.planning
  if (
    input.customPlan ||
    input.automation?.autoDeliver ||
    input.approvalPolicy?.plan !== 'required' ||
    input.approvalPolicy?.merge !== 'required' ||
    !input.budgets?.maxCalls ||
    !input.budgets?.maxWallMs ||
    (p?.native && !p.engineering) ||
    p?.live ||
    p?.subtasks ||
    p?.pytest ||
    usesProjectTests(p?.adapter) ||
    (p?.mcp && (!Array.isArray(p.mcp.queries) || !p.mcp.queries.length))
  )
    fail(403, 'REVIEW_PLAN', '该任务需要先核对计划。')
}

function consentHash(task: JobRecord) {
  const { selection, policy, planning, memory, authorizedApis } = task.orchestration
  const { files, references, test, native, fileOps, directoryOps, discovery, mcp, batchReview } =
    planning ?? {}
  return hash({
    root: task.workspacePath,
    selection,
    budgets: policy.budgets,
    ...conversationConsent(planning),
    ...(planning?.conversationExecution && planning.draftUnit && { draftCommand: task.command }),
    memory,
    authorizedApis,
    files,
    references,
    test,
    native,
    fileOps,
    directoryOps,
    discovery,
    mcp,
    batchReview,
  })
}

export function bindLaunch(
  task: JobRecord,
  input: { launch?: unknown; channelRevision?: number; conversation?: { binding: string } },
  pool: RuntimeMember[]
) {
  if (!input.launch) return
  const state = task.orchestration
  const ids = state.selection.candidates
  if (!ids?.length) fail(403, 'REVIEW_PLAN', '请确认本次任务的执行成员。')
  const { maxCost } = state.policy.budgets
  const billing = ids.flatMap((id) => {
    const agent = pool.find((a) => a.agentId === id)
    if (
      !agent ||
      (agent.explicit &&
        (!hasMemberConsent(state, agent) ||
          (!agent.priced && !(agent.acpFiles && agent.runNative && !agent.metered))))
    )
      fail(403, 'REVIEW_PLAN', '请确认本次任务的执行成员。')
    if (!agent.metered && !agent.priced) return []
    if (
      !agent.priced ||
      !validRates(agent.billingRates) ||
      !agent.providerId ||
      !agent.modelId ||
      !agent.connection?.accountKey ||
      !agent.connection.connectionId ||
      agent.connection.configVersion == null ||
      !agent.current?.() ||
      maxCost?.currency !== agent.billingRates.currency ||
      !(maxCost.amount > 0) ||
      !state.policy.unknownResources.allowedKinds.includes('unknown_quota')
    )
      fail(403, 'REVIEW_PLAN', '请核对本次任务的计费成员和费用上限。')
    const { connectionId, accountKey, configVersion } = agent.connection
    return [
      {
        agentId: id,
        providerId: agent.providerId,
        connection: { connectionId, accountKey, configVersion },
        modelId: agent.modelId,
        ratesHash: hash(agent.billingRates),
      },
    ]
  })
  if (!billing.length && (maxCost || state.policy.unknownResources.grantsAllowed))
    fail(403, 'REVIEW_PLAN', '请核对本次任务的计费成员和费用上限。')
  state.launch = {
    submittedAt: task.createdAt,
    autoStart: true,
    consentHash: consentHash(task),
    ...(billing.length && { billing }),
    ...(task.channelId && { channelRevision: input.channelRevision }),
    ...(input.conversation && { binding: input.conversation.binding }),
  }
}

function needsReview(state: JobState) {
  return (
    state.verificationTier === 'V2' && state.workflow !== 'independent_review' && state.plan.nodes.length > 1
  )
}

export function checkLaunchBudget(state: JobState) {
  const nodes = state.plan.nodes.length
  const minimum = state.plan.strategy === 'review_loop' ? Math.max(nodes, 4) : nodes
  if (
    countedCalls(state.invocations) + minimum + Number(!!state.planning?.visual) >
    state.policy.budgets.maxCalls
  )
    fail(409, 'BUDGET_EXCEEDED', '计划需要的调用次数超出创建时确认的上限。')
}

function validateBilledAgent(
  current: RuntimeMember | undefined,
  item: NonNullable<NonNullable<JobState['launch']>['billing']>[number]
) {
  if (
    !current?.priced ||
    !current.current?.() ||
    !current.connection ||
    !current.billingRates ||
    current.providerId !== item.providerId ||
    current.modelId !== item.modelId ||
    hash(current.connection) !== hash(item.connection) ||
    hash(current.billingRates) !== item.ratesHash
  )
    fail(409, 'CONNECTION_CHANGED', '计费成员或费率已变化。')
}

export function checkCompanionBilling(
  job: JobRecord,
  pool: RuntimeMember[],
  room?: { revision: number; preferences?: { project?: { id: string } | null } }
) {
  const state = job.orchestration,
    launch = state.launch
  if (
    !state.planning?.conversationExecution ||
    !(state.planning.runCompanion || state.planning.projectTypes) ||
    !launch?.billing?.length ||
    state.planVersion !== 1
  )
    return
  if (!room || room.revision !== launch.channelRevision || room.preferences?.project?.id !== launch.binding)
    fail(409, 'CHANNEL_CHANGED', '会话成员或项目绑定有变化，请重新确认。')
  if (!launch.grantDigest || launch.grantDigest !== hash(state.grants))
    fail(409, 'REVIEW_PLAN', '原有计费授权已变化，请重新确认。')
  for (const item of launch.billing)
    validateBilledAgent(
      pool.find((a) => a.agentId === item.agentId),
      item
    )
}

// Prepare read-only snapshots before opening a write transaction. The actual
// grant, approval and plan are committed together, or all left for review.
export function firstPlanApproval({
  prepareProject,
  verifyPlanConsent,
  store,
  resources,
  members,
}: {
  verifyPlanConsent?: (draft: JobRecord) => void
  prepareProject: (draft: JobRecord) => Promise<(state: JobState) => void>
  store: { channel: (id: string) => { revision: number; preferences?: { project?: { id: string } | null } } }
  resources: Parameters<typeof changeGrant>[4]
  members: (draft: JobRecord) => RuntimeMember[]
}): FirstPlan {
  let planHash: string | undefined
  let reason: string | undefined
  let apply: ((state: JobState) => void) | undefined
  let used = false
  function confirmChannel(
    id: string,
    launch: Pick<NonNullable<JobState['launch']>, 'binding' | 'channelRevision'>
  ) {
    const room = store.channel(id)
    if (
      room.revision !== launch.channelRevision ||
      (launch.binding && room.preferences?.project?.id !== launch.binding)
    )
      fail(409, 'CHANNEL_CHANGED', '会话成员或项目绑定有变化，请重新确认。')
  }
  function grantsIntact(state: JobState, launch: NonNullable<JobState['launch']>) {
    return launch.grantDigest ? hash(state.grants) === launch.grantDigest : !state.grants.length
  }
  return {
    async prepare(draft, preview) {
      const state = draft.orchestration
      if (state.status !== 'awaiting_approval' || state.planVersion !== 1 || state.replans?.length) return
      try {
        if (state.planning?.runCompanion)
          fail(403, 'COMPANION_APPROVAL', '须在桌面确认计划和配套测试后执行。')
        if (state.planning?.projectTypes)
          fail(403, 'PROJECT_TYPES_APPROVAL', '请在桌面核对本机项目类型检查范围。')
        if (preview) confirmChannel(preview.channelId, preview)
        if (state.launch?.binding && draft.channelId) confirmChannel(draft.channelId, state.launch)
        checkLaunchBudget(state)
        planHash = planDigest(state, hash)
        if (planHash !== state.planHash) fail(409, 'REVIEW_PLAN', '计划已变化。')
        if (state.project) apply = await prepareProject(draft)
      } catch (err) {
        reason = String(errorInfo(err).code ?? 'REVIEW_PLAN')
      }
    },
    approve(draft, now, db) {
      const state = draft.orchestration
      const launch = state.launch
      if (
        !launch?.autoStart ||
        used ||
        state.status !== 'awaiting_approval' ||
        state.planVersion !== 1 ||
        state.replans?.length ||
        launch.startedAt
      )
        return state
      used = true
      const review = (reason: string) => ({ ...state, launch: { ...launch, autoStart: false, reason } })
      if (reason) return review(reason)
      if (
        !grantsIntact(state, launch) ||
        state.approvals.length ||
        needsReview(state) ||
        state.project?.reviewedExtras ||
        state.policy.automation?.autoDeliver ||
        state.policy.approval.merge !== 'required' ||
        state.invocations.some((call) => call.status === 'unknown') ||
        consentHash(draft) !== launch.consentHash ||
        !planHash ||
        state.planHash !== planHash ||
        planDigest(state, hash) !== planHash ||
        (state.project && !apply)
      )
        return review('REVIEW_PLAN')
      const actor = 'desktop-launch'
      db.exec('SAVEPOINT first_plan')
      try {
        checkLaunchBudget(state)
        if (draft.channelId) confirmChannel(draft.channelId, launch)
        verifyPlanConsent?.(draft)
        const next = transition(
          state,
          {
            type: 'approval',
            decision: 'approve',
            gate: 'plan',
            planVersion: 1,
            planHash,
            note: '沿用创建时的执行授权，写回仍需确认',
          },
          { actor, now, planHash }
        )
        next.launch = { ...launch, startedAt: now }
        next.grants = launch.grantDigest ? [...state.grants] : []
        if (next.project) next.project = { ...next.project }
        apply?.(next)
        if (launch.billing?.length) {
          const pool = members(draft)
          const assigned = state.plan.nodes.map(
            (n) => state.assignments?.[n.id] ?? n.selection?.pinned ?? state.selection.candidates[0]
          )
          if (state.planning?.visual) assigned.push(state.planning.visualAgent)
          const { maxCalls, maxWallMs } = state.policy.budgets
          for (const item of launch.billing) {
            if (!assigned.includes(item.agentId)) continue
            const current = pool.find((a) => a.agentId === item.agentId)
            validateBilledAgent(current, item)
            if (launch.grantDigest) continue
            const calls =
              maxCalls - countedCalls(state.invocations) - assigned.filter((id) => id !== item.agentId).length
            changeGrant(
              { ...draft, orchestration: next },
              'grants',
              {
                kind: 'unknown_quota',
                providerId: item.providerId,
                connection: item.connection,
                resourceKeys: [item.modelId],
                reason: '创建任务时已确认成员和费用上限',
                limits: { maxCalls: calls, maxWallMs },
                expiresAt: new Date(Date.parse(now) + maxWallMs).toISOString(),
              },
              { now, actor, allowedKinds: resources?.allowedKinds ?? [] },
              resources,
              db
            )
          }
        }
        db.exec('RELEASE first_plan')
        return next
      } catch (err) {
        db.exec('ROLLBACK TO first_plan; RELEASE first_plan')
        return review(String(errorInfo(err).code ?? 'REVIEW_PLAN'))
      }
    },
  }
}
