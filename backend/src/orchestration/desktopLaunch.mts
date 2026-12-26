type LaunchBilling = {
  agentId: string
  providerId: string
  connection: import('../contracts.mjs').ResourceGrant['scope']['connection']
  modelId: string
}
import { required } from '../required.mjs'
import type { JobRecord, RuntimeMember } from '../contracts.mjs'
import type { SqlStore } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mjs'
import { changeGrant, fail } from './taskDefinition.mjs'

// Only the main-window IPC can attach this intent. Neither the plan nor a task
// loaded during recovery constitutes permission to start a second time.
export function checkLaunch(
  input: Partial<import('../contracts.mjs').DraftInput> & { launch?: string; memory?: unknown },
  actor: string
) {
  if (input.launch === undefined) return
  if (actor !== 'desktop' || input.launch !== 'first-plan')
    fail(403, 'DESKTOP_LAUNCH', '请在桌面端发起任务。')
  const planning: Record<string, unknown> | undefined = input.planning
  const unsafe =
    input.customPlan ||
    input.memory ||
    input.automation?.autoDeliver ||
    input.project?.test ||
    input.approvalPolicy?.plan !== 'required' ||
    input.approvalPolicy?.merge !== 'required' ||
    !input.budgets?.maxCalls ||
    !input.budgets?.maxWallMs ||
    [
      'native',
      'live',
      'pytest',
      'test',
      'targets',
      'fileOps',
      'directoryOps',
      'subtasks',
      'mcp',
      'batchReview',
      'exploration',
    ].some((key) => planning?.[key])
  if (unsafe) fail(403, 'REVIEW_PLAN', '该任务需要先核对计划。')
}

export function bindLaunch(
  task: JobRecord,
  input: { launch?: unknown; channelRevision?: unknown },
  pool: RuntimeMember[]
) {
  if (!input.launch) return
  const state = task.orchestration
  const ids = state.selection.candidates
  if (
    !ids?.length ||
    state.authorizedApis?.length ||
    ids.some((id) => !pool.some((a) => a.agentId === id && !a.explicit))
  )
    fail(403, 'REVIEW_PLAN', '请确认本次任务的执行成员。')
  const metered = pool.filter((agent) => ids.includes(agent.agentId) && (agent.metered || agent.priced))
  const { maxCost } = state.policy.budgets
  let billing: LaunchBilling | undefined
  if (metered.length || maxCost || state.policy.unknownResources.grantsAllowed) {
    const [agent] = metered
    if (
      metered.length !== 1 ||
      agent?.providerId !== 'bailian' ||
      !agent.metered ||
      !agent.priced ||
      !agent.connection?.accountKey ||
      !agent.current?.() ||
      maxCost?.currency !== 'CNY' ||
      !(maxCost.amount > 0) ||
      !state.policy.unknownResources.allowedKinds.includes('unknown_quota')
    )
      fail(403, 'REVIEW_PLAN', '请核对本次任务的计费成员和费用上限。')
    const { connectionId, accountKey, configVersion } = required(agent.connection, 'connection')
    billing = {
      agentId: agent.agentId,
      providerId: required(agent.providerId, 'provider'),
      connection: { connectionId, accountKey, configVersion },
      modelId: required(agent.modelId, 'model'),
    }
  }
  state.launch = {
    submittedAt: task.createdAt,
    ...(billing && { billing }),
    ...(task.channelId && { channelRevision: input.channelRevision }),
  }
}

// Bind a metered assignment to the same account and the same cost, time and
// call limits shown on the creation button. A grant is never issued on replay.
export function approveLaunch(
  task: JobRecord,
  ctx: Parameters<typeof changeGrant>[3],
  db: SqlStore,
  resources: Parameters<typeof changeGrant>[4],
  store: { channel: (arg1: string) => { revision: number } }
) {
  const state = task.orchestration
  const launch = state.launch
  if (
    !launch ||
    state.status !== 'awaiting_approval' ||
    state.planVersion !== 1 ||
    state.replans?.length ||
    state.grants.length ||
    state.approvals.length ||
    launch.startedAt ||
    state.project?.reviewedExtras ||
    state.project?.fileOps ||
    state.policy.automation?.autoDeliver ||
    state.policy.approval.merge !== 'required'
  )
    fail(409, 'REVIEW_PLAN', '任务范围有变化，请重新确认。')
  if (task.channelId && store.channel(task.channelId).revision !== required(launch, 'launch').channelRevision)
    fail(409, 'CHANNEL_CHANGED', '群成员配置有变化，请重新确认。')
  required(launch, 'launch').startedAt = ctx.now
  const billing = required(launch, 'launch').billing as LaunchBilling | undefined
  if (!billing) return
  const assigned = state.plan.nodes.map(
    (n) => state.assignments?.[n.id] ?? n.selection?.pinned ?? state.selection.candidates[0]
  )
  const visual = state.planning?.visualAgent === billing.agentId
  if (!assigned.includes(billing.agentId) && !visual) return
  const { maxCalls, maxWallMs } = state.policy.budgets
  const calls =
    maxCalls - state.invocations.length - assigned.filter((id: string) => id !== billing.agentId).length
  changeGrant(
    task,
    'grants',
    {
      kind: 'unknown_quota',
      providerId: billing.providerId,
      connection: billing.connection,
      resourceKeys: [billing.modelId],
      reason: '创建任务时已确认成员和费用上限',
      limits: { maxCalls: calls, maxWallMs },
      expiresAt: new Date(Date.parse(ctx.now) + maxWallMs).toISOString(),
    },
    ctx,
    resources,
    db
  )
}

export function firstPlanLauncher({
  route,
  update,
  isClosed,
}: {
  route: (method: string, url: string, body: Record<string, unknown> | undefined, actor: string) => unknown
  update: (id: string, kind: string, step: import('./engine/services.mjs').TransitionStep) => void
  isClosed: () => unknown
}) {
  const pending = new Set()
  async function start(task: JobRecord) {
    if (isClosed()) return
    const { planHash, planVersion } = task.orchestration
    try {
      await route(
        'POST',
        `/api/orchestration/tasks/${task.id}/approval`,
        {
          decision: 'approve',
          gate: 'plan',
          expectedUpdatedAt: task.updatedAt,
          planHash,
          planVersion,
          note: '沿用创建时的执行授权，写回仍需确认',
          idempotencyKey: `launch-${planHash}`,
        },
        'desktop-launch'
      )
    } catch (error) {
      if (isClosed()) return
      update(task.id, 'launchNeedsReview', (current: JobRecord) => {
        const state = current.orchestration
        if (state.status !== 'awaiting_approval' || current.updatedAt !== task.updatedAt) return
        required(state.launch, 'state.launch').reason = errorInfo(error).code ?? 'REVIEW_PLAN'
        return state
      })
    }
  }
  return (task: JobRecord) => {
    const { id, orchestration: state } = task
    const event = state.events.at(-1)
    if (!state.launch) return
    if (event?.kind === 'create' && event.actor === 'desktop') pending.add(id)
    if (!pending.has(id)) return
    if (state.status === 'planning' && state.planVersion === 0) return
    pending.delete(id)
    if (
      state.status === 'awaiting_approval' &&
      state.planVersion === 1 &&
      ['result', 'create'].includes(event?.kind ?? '')
    ) {
      // Let the planner release its engine job before dispatching execution.
      setImmediate(() => void start(task))
    }
  }
}
