import type { JobRecord, StepSpec } from '../contracts.mjs'
import type { Driver, RuntimeContext } from './drivers/runtime.mts'
import type { RouteConnection } from './routes/services.mjs'

type OrchestrationConfig = {
  dataFile: string
  broadcast: (name: string, payload: object) => void
  env?: NodeJS.ProcessEnv
  writeScopes?: string[]
  requiredGates?: string[]
  nativeHome?: string
  staticReview?: import('./reviewedChecks.mts').StaticReview
  candidateReview?: import('./reviewedChecks.mts').LocalReview
  fileOptions?: { includeOutputs?: string[]; protectedPaths?: string[] }
  mcp?: ReturnType<typeof import('../mcpManager.mts').createMcpManager>
  skills?: ReturnType<typeof import('../skills.mts').createSkills>
  pythonExecutable?: string
  pythonWheels?: string
  cardsAllowed?: () => Promise<boolean>
  legacyTask?: () => Promise<(id: string) => unknown>
  projectBook?: ReturnType<typeof import('../projects.mts').projects>
  memberHub?: RuntimeContext['memberHub']
  phone?: import('./remoteGate.mts').PhoneOptions
  schedulingWeights?: object
  localAgents?: Driver[]
  checks?: object
  browser?: import('./engine/services.mjs').EngineServices['browser']
  isOnline?: () => boolean
  registry?: () => Driver[] | Promise<Driver[]>
  connections?: () => RouteConnection[] | Promise<RouteConnection[]>
  resources?: import('../contracts.mjs').BillingResources
  integrationContext?: (task: JobRecord) => { subjectHash: string; acceptanceDefHash: string }
  onWriteback?: (event: { phase: string; kind?: string; index?: number; count?: number }) => void
  store?: ReturnType<typeof createApiStore>
}

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { SqlStore } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { createApiStore } from './apiStore.mts'
import { collaborationRecords } from './consultation.mts'
import { driverRuntime } from './driverPools.mts'
import { mobile } from './mobile.mts'
import { notifier } from './notifications.mts'
import { connectionFailure } from './recovery.mts'
import { createRecoveryCoordinator } from './recoveryCoordinator.mts'
import { proposeContinuation } from './replan.mts'
import { createRoutes } from './routes/index.mts'
import { projectServices } from './routes/projects.mts'
import { fail, hash, stage } from './taskDefinition.mts'
import { createTaskRuntime } from './taskRuntime.mts'
import { terminalTarget } from './workspace/checkpoint.mts'

export function createOrchestrationApi({
  dataFile,
  broadcast,
  writeScopes = [],
  requiredGates = [],
  onWriteback = undefined,
  nativeHome = path.join(path.dirname(dataFile), 'native'),
  candidateReview,
  staticReview,
  fileOptions = {} as { includeOutputs?: string[]; protectedPaths?: string[] },
  mcp = undefined,
  pythonExecutable = undefined,
  pythonWheels = process.env.NEKO_PYTHON_WHEELS,
  cardsAllowed = async () => false,
  legacyTask = undefined,
  projectBook = undefined,
  memberHub = undefined,
  phone = undefined,
  skills = undefined,
  schedulingWeights = undefined,
  env = process.env,
  localAgents = [],
  checks = {},
  browser = undefined,
  isOnline = undefined,
  registry = undefined,
  connections = undefined,
  resources = undefined,
  integrationContext = undefined,
  store = createApiStore(path.join(path.dirname(dataFile), 'orchestration.sqlite'), broadcast),
}: OrchestrationConfig) {
  projectBook?.onMemoryChange?.((root, notes) => store.experience?.vectors.prune(root, notes))
  const runtime = driverRuntime({ env, resources, localAgents, memberHub })
  const { models, agents } = runtime
  const options = {
    includeOutputs: fileOptions.includeOutputs,
    protectedPaths: [
      ...(fileOptions.protectedPaths ?? []),
      dataFile,
      ...['', '-wal', '-shm'].map((s) => path.join(path.dirname(dataFile), `orchestration.sqlite${s}`)),
    ],
  }

  const writing = new Set<string>()
  const afterWrite = new Map()
  const routes = new Set()
  let disposed = false
  const pending = new Map()

  let closed = false
  let draining: Promise<void>

  function get(id: string) {
    const task = store.read(id)
    if (!task) fail(404, 'TASK_NOT_FOUND', '找不到编排任务')
    return task
  }

  function record(task: JobRecord, kind: string, actor: string, now: string) {
    const state = task.orchestration
    task.updatedAt = now
    task.stage = stage(state.status)
    if (state.plan?.strategy === 'team')
      state.teamIds = [
        ...new Set(state.plan.nodes.map((n) => state.handoffs?.[n.id]?.to ?? state.assignments[n.id])),
      ]
    state.events.push({
      id: randomUUID(),
      seq: state.events.length + 1,
      at: now,
      actor,
      kind,
      planVersion: state.planVersion,
      payload: { status: state.status },
    })
    if ((kind === 'create' || kind === 'result') && state.launch?.startedAt === now)
      return record(task, 'autoApprovedPlan', 'desktop-launch', now)
    return task
  }

  // In-flight tail for clients joining between two persisted checkpoints.
  const outputTails = new Map()
  const notices = notifier(env, () => store.notices)
  const historyErrors = new Set<string>()
  function publish(task: JobRecord) {
    const tails = outputTails.get(task.id)
    if (tails) {
      for (const key of tails.keys())
        if (!task.orchestration.invocations.some((c) => c.id === key && c.status === 'running'))
          tails.delete(key)
      if (!tails.size) outputTails.delete(task.id)
    }
    notices.notify(task)
    sharing?.changed(task.id)
    schedule(task)
    broadcast('orchestration_event', { taskId: task.id, event: task.orchestration.events.at(-1) })
    const { plan, assignments, handoffs, status } = task.orchestration
    const member = (node: StepSpec) => handoffs?.[node.id]?.to ?? assignments[node.id]
    const members =
      plan && (handoffs || task.orchestration.teamIds)
        ? {
            teamIds: task.orchestration.teamIds,
            author: member(plan.nodes[0]),
            reviewer: plan.nodes.length > 1 ? member(plan.nodes[plan.nodes.length - 1]) : null,
          }
        : undefined
    broadcast('orchestration_snapshot', {
      taskId: task.id,
      updatedAt: task.updatedAt,
      status,
      planVersion: task.orchestration.planVersion,
      members,
    })
  }

  function update(id: string, kind: string, step: import('./engine/services.mjs').TransitionStep) {
    if (disposed) return
    if (pending.has(id)) {
      // pending is an unresolved rollback or a foreign writer, not an ordinary lock.
      // Do not execute a stale callback against someone else's workspace.
      store.defer(id, kind, pending.get(id))
      broadcast('orchestration_deferred', { taskId: id, kind })
      return
    }
    if (writing.has(id)) {
      if (!afterWrite.has(id)) afterWrite.set(id, [])
      afterWrite.get(id).push({ kind, step })
      return
    }
    const { task } = store.commit(null, null, (db: SqlStore) => {
      const current = get(id)
      const now = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString()
      const state = step(current, now, db)
      if (!state) return
      const next = proposeContinuation(state, hash, now)
      if (next !== state) kind = 'continuationProposed'
      current.orchestration = connectionFailure(next, now)
      return record(current, kind, 'engine', now)
    })
    if (task) publish(task)
    return task
  }

  // Reuse the manual merge transaction, including the workspace lock, rollback and idempotency.
  async function deliver(task: JobRecord) {
    const { subjectHash } = task.orchestration
    try {
      await route(
        'POST',
        `/api/orchestration/tasks/${task.id}/approval`,
        {
          gate: 'merge',
          decision: 'approve',
          subjectHash,
          expectedUpdatedAt: task.updatedAt,
          idempotencyKey: `auto-${subjectHash}`,
        },
        'engine'
      )
    } catch (error) {
      // An external edit requires a fresh desktop decision. Keep the existing
      // gate open without retrying the auto-delivery or reserving more calls.
      if (errorInfo(error).code === 'WRITEBACK_REVIEW_REQUIRED') return
      update(task.id, 'deliveryBlocked', (current: JobRecord) => {
        const state = current.orchestration
        if (state.status !== 'awaiting_merge_approval' || state.subjectHash !== subjectHash) return
        return {
          ...state,
          status: 'blocked',
          blockedReason: String(errorInfo(error).code ?? 'DELIVERY_FAILED'),
        }
      })
    }
  }

  function route(
    method: string,
    pathname: string,
    input: Record<string, unknown> | undefined = undefined,
    actor = 'local-user',
    checkAccess: (() => void) | undefined = undefined,
    retryWrite: { id: string; token: string } | undefined = undefined
  ) {
    if (closed) fail(503, 'CLOSING', '服务正在关闭。')
    const work = runRoute(method, pathname, input, actor, checkAccess, retryWrite)
    routes.add(work)
    return work.finally(() => routes.delete(work))
  }

  const project = projectServices({
    pythonExecutable,
    pythonWheels,
    browser,
    options,
    nativeHome,
    projectBook,
    // Resolve lazily because recovery also checks the project's current baseline.
    open: () => open(),
    get,
    env,
    route,
  })

  const { environment, checkCheckpoint, desktopProject } = project
  const team = createTaskRuntime({
    localAgents,
    env,
    schedulingWeights,
    store,
    runtime,
    agents,
    checks,
    get,
    environment,
    mcp,
    pythonExecutable,
    pythonWheels,
    options:
      candidateReview || staticReview ? { ...options, review: candidateReview, staticReview } : options,
    nativeHome,
    models,
    resources,
    skills,
    dataFile,
    update,
    deliver,
    browser,
    isOnline,
    broadcast,
    historyErrors,
    outputTails,
  })

  const { directoryForChat, engine } = team
  const isClosed = () => closed

  const { open, schedule, stop } = createRecoveryCoordinator({
    store,
    pending,
    get,
    options,
    onWriteback,
    route,
    update,
    engine,
    checkCheckpoint,
    isClosed,
    isOnline,
  })

  const runRoute = createRoutes({
    project,
    team,
    runtime,
    host: {
      registry,
      memberHub,
      env,
      mcp,
      connections,
      dataFile,
      writeScopes,
      requiredGates,
      browser,
      resources,
      nativeHome,
      integrationContext,
      onWriteback,
      legacyTask,
      cardsAllowed,
      options,
    },
    session: {
      open,
      get,
      pending,
      store,
      historyErrors,
      outputTails,
      writing,
      record,
      afterWrite,
      update,
      publish,
      notices,
      isClosed,
    },
  })

  const sharing =
    phone && mobile({ options: phone, open, get, route, agents, store, runtime, directoryForChat })
  return {
    setAcp(entries: Driver[]) {
      runtime.replace(entries)
    },
    runningRelays: store.runningRelays,
    desktopPhone: sharing?.desktop,
    closePhone: sharing?.close,

    desktopProject,

    idle: () => Promise.allSettled([engine.idle(), draining]),
    // Expose project metadata to workspace tools without creating a second legacy task.
    async terminalDirectory(id: string, callId: string) {
      await open()
      return terminalTarget(nativeHome, get(id), callId)
    },
    roomBusy: () => store.roomBusy?.() ?? false,
    async channelFeed(id: string) {
      await open()
      return store.channelFeed(id)
    },
    async workspace(id: string) {
      await open()
      const { title, command, workspacePath, updatedAt, orchestration: state } = get(id)
      return {
        id,
        title,
        command,
        workspacePath,
        updatedAt,
        stage: stage(state.status),
        collaborationRecords: collaborationRecords(state),
        coreStatus: state.status,
        artifacts: [],
        delivery: state.documents && {
          files: Object.keys(state.documents)
            .filter((f) => state.documents[f] !== null)
            .map((path) => ({ path })),
        },
      }
    },
    async start() {
      if (existsSync(path.join(path.dirname(dataFile), 'orchestration.sqlite'))) await open()
    },
    close() {
      if (closed) return draining
      store.stopRoom?.()
      notices.close()
      sharing?.close()
      closed = true

      const opened = stop()

      const stops = engine.close()
      draining = Promise.allSettled([opened, stops, runtime.close(), ...routes]).then(async () => {
        await engine.idle()
        disposed = true
        await store.close()
      })
      return draining
    },
    async handle(
      method: string,
      pathname: string,
      input?: Record<string, unknown>
    ): Promise<{ status: number; body: Record<string, unknown> }> {
      try {
        const result = await route(method, pathname, input)
        if (
          !result ||
          typeof result !== 'object' ||
          !('status' in result) ||
          typeof result.status !== 'number' ||
          !('body' in result)
        )
          throw Error('无效的服务响应')
        return result as { status: number; body: Record<string, unknown> }
      } catch (error) {
        const { code } = errorInfo(error)
        const status =
          errorInfo(error).status ??
          (Object.hasOwn(errorInfo(error), 'field')
            ? 400
            : ['INVALID_TRANSITION', 'ORCHESTRATION_CONFLICT', 'WORKSPACE_CHANGED'].includes(String(code))
              ? 409
              : 500)
        if (status >= 500 && status !== 503) throw error
        return {
          status,
          body: {
            code: code ?? 'INVALID_REQUEST',
            error: errorInfo(error).message,
            ...(!!errorInfo(error).environment && { environment: errorInfo(error).environment }),
          },
        }
      }
    },
  }
}
