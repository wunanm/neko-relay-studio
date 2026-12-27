import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { required } from '../../required.mts'
import { bindLaunch, checkLaunch } from '../desktopLaunch.mts'
import { expandDirectories } from '../directoryOps.mts'
import { registration } from '../drivers/catalog.mts'
import { requireEnvironment } from '../environment.mts'
import { discover } from '../exploration.mts'
import { prepareContext } from '../projectContext.mts'
import { resolveScripts } from '../projectScripts.mts'
import { createTask, fail, hash } from '../taskDefinition.mts'
import { prepareDecision } from '../tieredPlan.mts'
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
type PreparedTask = ReturnType<typeof createTask> & { channelSeats?: ChannelSeat[]; channelId?: string }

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

  const authorizedInput = input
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
    if (!id) await validateRoot(input.workspacePath)
    if (!retryWrite) await open()
    if (pending.has(id)) fail(409, 'WRITEBACK_PENDING', required(pending.get(id), 'pending'))
  }

  async function applyPlanningEngineeringContext() {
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
        p.live = await resolveScripts(input.workspacePath, required(input.planning?.live, 'live'), options)
      }
      if (input.planning?.live) {
        await applyPlanningLive()
      }
      const s = required(prepared, 'prepared').orchestration
      async function applySPlanningEngineering() {
        s.environment = await environment(input.workspacePath, s.planning, s.planning.native)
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
      if (input.context)
        required(prepared, 'prepared').orchestration.context = await prepareContext(
          required(prepared, 'prepared'),
          input.context,
          agents,
          options,
          path.dirname(dataFile)
        )
    }
    await attachContext()
    if (input.mode === 'smart' && input.planning?.tiered === true) {
      await prepareDecision(prepared, authorizedInput, agents, hash, options)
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

  function createBoundTask(ctx: RunContext) {
    let seats: ReturnType<typeof selectChannelSeats>

    if (input.channelId !== undefined) {
      seats = selectChannelSeats(actor, input, store, directoryForChat)
    }
    const pool = seats ? participants({ channelSeats: seats, orchestration: {} }) : agents
    if (
      seats &&
      pool.some((a) => (a.health?.status && a.health.status !== 'available') || a.health?.remaining === 0)
    )
      fail(409, 'CHANNEL_UNAVAILABLE', '该工友连接或额度暂不可用，请刷新后再选择。')
    const current: PreparedTask =
      prepared ?? createTask(input, { ...ctx, agents: pool, pythonAvailable: pythonAvailable() })
    if (seats) current.channelSeats = seats
    if (input.channelId !== undefined) {
      current.channelId = input.channelId
    }
    const s = current.orchestration
    const ids =
      s.selection.candidates?.filter((id) => agents.some((a) => a.explicit && a.agentId === id)) ?? []
    if (ids.length) {
      // The IPC launcher adds its own marker after the user approves this exact request.
      const { launch, ...submitted } = authorizedInput
      if (!memberHub?.consume(launch ? submitted : authorizedInput))
        fail(403, 'MEMBER_CONSENT', '请在桌面端确认本次任务允许使用的外部成员')
      s.authorizedApis = ids
    }
    bindLaunch(current, input, pool)
    return current
  }

  return { ensureWorkspace, workspaceInput: () => input, prepareNewTask, createBoundTask }
}
