import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { required } from '../../required.mts'
import { bindLaunch, checkLaunch } from '../desktopLaunch.mts'
import { expandDirectories } from '../directoryOps.mts'
import { registration } from '../drivers/catalog.mts'
import { requiresSpendCap } from '../drivers/memberRegistry.mts'
import { acpBinding } from '../drivers/shared/acpBinding.mts'
import { requireEnvironment } from '../environment.mts'
import { discover } from '../exploration.mts'
import { prepareContext } from '../projectContext.mts'
import { resolveScripts } from '../projectScripts.mts'
import { createTask, fail, hash } from '../taskDefinition.mts'
import { prepareDecision } from '../tieredPlan.mts'
import { conversationContext } from './conversationLaunch.mts'
import type { CommandBody, RouteServices, RunContext, TaskCommand } from './services.mjs'

type ChannelSeat = {
  id: string
  key: string
  agentId: string
  driverId?: string
  modelId?: string
  reasoningEffort?: string | null
  name?: string
  modelLabel?: string
  reviewOnly?: boolean
}
type PreparedTask = ReturnType<typeof createTask> & {
  channelSeats?: ChannelSeat[]
  channelId?: string
  executionThread?: string
}

function selectChannelSeats(
  actor: string,
  input: CommandBody,
  store: RouteServices['session']['store'],
  directoryForChat: RouteServices['team']['directoryForChat']
): ChannelSeat[] | undefined {
  if (!['desktop', 'local-user'].includes(actor) || typeof input.channelId !== 'string')
    fail(403, 'INVALID_CHANNEL', '会话无效')
  const group = store.channel(input.channelId)
  if (input.channelRevision != null && group.revision !== input.channelRevision)
    fail(409, 'CHANNEL_CHANGED', '群成员配置已更新，请重新打开任务。')
  const { routes, people } = directoryForChat()
  const available: ChannelSeat[] = group.members.flatMap(({ id, key }: { id: string; key: string }) => {
    const route = routes.get(key)
    if (!route || route.profile.memberId !== id) return []
    const { agentId, driverId, modelId, reasoningEffort } = route.profile
    return [
      {
        id,
        key,
        agentId,
        driverId,
        modelId,
        reasoningEffort,
        name: people.find((person: { id: string }) => person.id === id)?.name,
        modelLabel: route.option.modelLabel,
        reviewOnly: route.option.reviewOnly,
      },
    ]
  })
  const ids =
    input.mode === 'single'
      ? [input.singleAgent]
      : input.collaboration
        ? [input.collaboration.author, input.collaboration.reviewer]
        : (input.project?.members ?? input.selection?.candidates)
  if (
    input.customPlan ||
    (input.mode === 'smart' && !ids?.length) ||
    (ids && (!Array.isArray(ids) || ids.some((id) => !available.some((a) => a.agentId === id))))
  )
    fail(403, 'CHANNEL_MEMBER', '请从本会话已邀请的成员中选择执行人。')
  if (input.conversation) {
    const seats = available.filter((a) => ids?.includes(a.agentId))
    if (
      !ids?.length ||
      seats.length !== ids.length ||
      seats.some(
        (seat) =>
          !routes.get(seat.key)?.option.canExecute ||
          (input.planning?.native && !routes.get(seat.key)?.agent.runNative)
      )
    )
      fail(403, 'EXECUTION_MEMBERS', '会话成员不可用或需要单独授权，请在高级编排中确认。')
    return seats
  }
  if (input.mode === 'single' || input.collaboration)
    return available.filter((a) => !!ids?.includes(a.agentId))
  if (ids?.some((id) => available.find((seat) => seat.agentId === id)?.reviewOnly))
    fail(400, 'TEXT_ONLY', '该接入仅支持单人文本和双人审查。')
  return undefined
}

// The original object carries member consent. Workspace defaults must never replace that identity.

export function taskCreation(
  services: import('./services.mjs').RouteServices,
  { id, actor, input, retryWrite }: Pick<TaskCommand, 'id' | 'actor' | 'input' | 'retryWrite'>
) {
  const {
    host: {
      memberHub,
      env,
      mcp,
      dataFile,
      writeScopes,
      requiredGates,
      browser,
      resources,
      nativeHome,
      options,
    },
    session: { open, pending, store },
    project: { environment, pythonAvailable, validateRoot, snapshotMemory },
    team: { directoryForChat, participants },
    runtime: { agents },
  } = services
  let prepared: PreparedTask | undefined
  let conversation: ReturnType<typeof conversationContext>

  const authorizedInput = input
  function draft(body: CommandBody): asserts body is CommandBody & import('../../contracts.mjs').DraftInput {
    if (
      typeof body.workspacePath !== 'string' ||
      typeof body.mode !== 'string' ||
      typeof body.title !== 'string' ||
      typeof body.command !== 'string'
    )
      fail(400, 'INVALID_TASK', '任务缺少标题、模式、内容或工作目录。')
  }
  async function applyWorkspacePath() {
    const textTask =
      input.mode === 'single' ||
      (input.mode === 'custom' && input.collaboration) ||
      (input.mode === 'smart' && input.planning?.textOnly === true)
    if (
      !textTask ||
      input.project ||
      input.context ||
      input.memory ||
      input.customPlan ||
      (input.planning && !input.planning.textOnly)
    )
      fail(400, 'INVALID_WORKSPACE', '工程或资料任务需要指定目录')
    // A retry resolves to the same isolated directory, never to the caller's cwd.
    const workspacePath = path.join(
      path.dirname(dataFile),
      'text-spaces',
      hash([actor, input.idempotencyKey])
    )
    await mkdir(workspacePath, { recursive: true })
    input = { ...input, workspacePath }
  }
  async function ensureWorkspace() {
    if (!id) checkLaunch(input, actor)
    if (!id && (input.workspacePath === '' || input.workspacePath == null)) {
      await applyWorkspacePath()
    }
    if (!id) {
      draft(input)
      await validateRoot(input.workspacePath)
    }
    if (!retryWrite) await open()
    if (pending.has(id)) fail(409, 'WRITEBACK_PENDING', required(pending.get(id), 'pending'))
  }

  async function applyPlanningEngineeringContext() {
    draft(input)
    const { workspacePath } = input
    if (input.conversation) {
      conversation = conversationContext(actor, input, store)
      selectChannelSeats(actor, input, store, directoryForChat)
    }
    if (input.mode !== 'smart' && (input.context || input.planning?.live))
      fail(400, 'INVALID_MODE', '项目资料仅用于智能编排')
    const memory = input.memory !== undefined ? await snapshotMemory(input) : undefined
    const expanded =
      input.planning?.directoryOps === undefined
        ? undefined
        : await expandDirectories(
            input.workspacePath,
            { ...input.planning, directoryOps: input.planning.directoryOps },
            options
          )
    prepared = createTask(expanded ? { ...input, planning: expanded.planning } : input, {
      env,
      actor,
      pythonAvailable: pythonAvailable(),
      agents,
      memory,
      now: new Date().toISOString(),
      writeScopes,
      requiredGates,
      browser: !!browser,
      allowedKinds: resources?.allowedKinds ?? [],
    })
    function applyExpanded() {
      if (!required(prepared, 'prepared').orchestration.planning?.native)
        fail(400, 'INVALID_DIRECTORY_OPERATION', '请启用智能原生工程。')
      required(prepared, 'prepared').orchestration.planning.directoryOps = required(
        expanded,
        'expanded'
      ).moves
    }
    if (expanded) {
      applyExpanded()
    }
    async function applyPlanningMcp() {
      const p = required(prepared, 'prepared').orchestration.planning
      if (
        !mcp ||
        !p?.native ||
        !required(prepared, 'prepared').orchestration.selection.candidates?.some(
          (id) => registration(id)?.supportsMcp
        )
      )
        fail(400, 'INVALID_MCP_TASK', '请在原生工程中选择百炼直连大肥鱼。')
      p.mcp = await required(mcp, 'mcp').bindTask(required(input.planning?.mcp, 'mcp'))
    }
    if (input.planning?.mcp) {
      await applyPlanningMcp()
    }
    async function prepareEngineering() {
      async function applyPlanningLive() {
        const p = required(prepared, 'prepared').orchestration.planning
        if (!p.engineering || !p.browser || p.test || !p.generateTests)
          fail(400, 'INVALID_PROJECT_SCRIPTS', '真实项目验收需要桌面浏览器、自主工程与页面用例。')
        p.live = await resolveScripts(workspacePath, required(input.planning?.live, 'live'), options)
      }
      if (input.planning?.live) {
        await applyPlanningLive()
      }
      const s = required(prepared, 'prepared').orchestration
      async function applySPlanningEngineering() {
        s.environment = await environment(workspacePath, s.planning, s.planning.native)
        requireEnvironment(s.environment)
        if (s.planning.pytest) Object.assign(s.planning, { pytest: s.environment.pytestPlan })
        if (s.planning.projectTests) Object.assign(s.planning, { projectTests: s.environment.testPlan })
      }
      if (s.planning?.engineering) {
        await applySPlanningEngineering()
      }
      async function applyPlanningExploration() {
        if (env.NEKO_EXPLORATION === '0') fail(403, 'EXPLORATION_DISABLED', '开放检索已关闭。')
        await discover({
          home: nativeHome,
          task: required(prepared, 'prepared'),
          options,
          exclude: required(input.planning, 'input.planning').exploration?.exclude,
        })
      }
      if (input.planning?.exploration !== undefined) {
        await applyPlanningExploration()
      }
    }
    await prepareEngineering()

    async function attachContext() {
      if (!input.context && !conversation) return
      const data = await prepareContext(
        required(prepared, 'prepared'),
        input.context ?? {},
        agents,
        options,
        path.dirname(dataFile)
      )
      if (conversation) data.conversation = conversation
      required(prepared, 'prepared').orchestration.context = data
    }
    await attachContext()
    if (input.mode === 'smart' && input.planning?.tiered === true) {
      await prepareDecision(prepared, input, agents, hash, options)
    }
  }
  async function prepareNewTask(scope: string) {
    if (
      !id &&
      (input.planning?.tiered === true ||
        input.planning?.engineering === true ||
        input.context ||
        input.planning?.directoryOps !== undefined ||
        input.planning?.live ||
        input.planning?.mcp ||
        input.memory !== undefined ||
        input.launch) &&
      !store.hasCommand(scope)
    ) {
      await applyPlanningEngineeringContext()
      return prepared
    }
  }

  function authorizeExternal(s: PreparedTask['orchestration']) {
    const ids =
      s.selection.candidates?.filter((id) => agents.some((a) => a.explicit && a.agentId === id)) ?? []
    if (ids.length) {
      // Reject an impossible grant up front, before a different planner
      // spends a call or the selected provider receives any project text.
      const needsCap = agents.some((a) => ids.includes(a.agentId) && requiresSpendCap(a))
      if (
        needsCap &&
        (!resources?.verifyGrant ||
          !['unknown_quota', 'unknown_cost'].every((kind) =>
            s.policy.unknownResources.allowedKinds.includes(kind)
          ))
      ) {
        fail(403, 'UNKNOWN_RESOURCE_BLOCKED', '此工友的任务需要单独核验额度和费用上限。请改选可用成员。')
      }
      const bindings = agents.flatMap((agent) => {
        if (!agent.acpFiles || !ids.includes(agent.agentId)) return []
        const stamp = acpBinding(agent)
        if (!stamp) fail(403, 'MEMBER_CONSENT', '请先在接入中心验证 ACP 连接，再重新确认授权。')
        return [[agent.agentId, stamp] as const]
      })
      // The IPC launcher adds its own marker after the user approves this exact request.
      const { launch, ...submitted } = authorizedInput
      if (
        !memberHub?.consume(
          launch ? submitted : authorizedInput,
          bindings.map(([, stamp]) => stamp)
        )
      )
        fail(403, 'MEMBER_CONSENT', '请在桌面端确认本次任务允许使用的外部成员')
      s.authorizedApis = ids
      if (bindings.length) s.acpBindings = Object.fromEntries(bindings)
    }
  }
  function createBoundTask(ctx: RunContext) {
    draft(input)
    let seats: ReturnType<typeof selectChannelSeats>

    if (
      input.conversation &&
      (!conversation || hash(conversationContext(actor, input, store)) !== hash(conversation))
    )
      fail(409, 'HISTORY_CHANGED', '任务资料已变化，请重新提交。')
    if (input.channelId !== undefined) {
      seats = selectChannelSeats(actor, input, store, directoryForChat)
    }
    const pool = seats ? participants({ channelSeats: seats, orchestration: {} }) : agents
    if (
      seats &&
      ((input.conversation && pool.length !== seats.length) ||
        pool.some((a) => (a.health?.status && a.health.status !== 'available') || a.health?.remaining === 0))
    )
      fail(409, 'CHANNEL_UNAVAILABLE', '该工友连接或额度暂不可用，请刷新后再选择。')
    const current: PreparedTask =
      prepared ?? createTask(input, { ...ctx, agents: pool, pythonAvailable: pythonAvailable() })
    if (seats) current.channelSeats = seats
    if (input.conversation) current.executionThread = input.conversation.thread ?? ''
    if (input.channelId !== undefined) {
      current.channelId = input.channelId
    }
    authorizeExternal(current.orchestration)
    bindLaunch(current, input, pool)
    return current
  }

  return { ensureWorkspace, workspaceInput: () => input, prepareNewTask, createBoundTask }
}
