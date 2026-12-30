import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { errorInfo } from '../../errorInfo.mts'
import { imagePaths } from '../../media.mts'
import { required } from '../../required.mts'
import { collaborationRecords } from '../consultation.mts'
import { memberRegistry } from '../drivers/memberRegistry.mts'
import { gitDelivery } from '../gitDelivery.mts'
import { inspectReplan } from '../replan.mts'
import { ageHolds } from '../settlement.mts'
import { fail, publicTask, text } from '../taskDefinition.mts'
import { historyPage } from '../terminalJournal.mts'
import { executionProgress } from '../executionProgress.mts'
import { createTaskCommands } from './taskCommands.mts'

export function taskRoutes(services: import('./services.mjs').RouteServices) {
  const {
    runtime,
    host: { registry, memberHub, env, mcp, connections, dataFile, options },
    session: { open, get, pending, store, historyErrors, outputTails },
    project: { environment },
    team: { reviewAlternates },
    runtime: { agents, models },
  } = services

  const commitCommand = createTaskCommands(services)

  async function handleLedger(id: string, action: string) {
    await open()
    // Expiry is a projection on the detached read. A visit must never commit
    // a legacy status migration, refresh activity or trigger scheduling.
    const task = get(id)
    if (pending.has(id)) task.writebackIssue = pending.get(id)
    ageHolds(task.orchestration, new Date().toISOString())
    if (action === 'comparison')
      return { status: 200, body: required(store.experience, 'experience').compare(task) }
    if (action) {
      const overdue = new Map(
        (task.orchestration.reservations ?? [])
          .filter((r: { status: string }) => r.status === 'unresolved')
          .map((r) => [r.invocationId, r.resolveBy])
      )
      const ledger = store
        .ledger(id)
        .map((entry) =>
          overdue.has(entry.invocationId)
            ? { ...entry, phase: 'unresolved', resolveBy: overdue.get(entry.invocationId) }
            : entry
        )
      return { status: 200, body: { ledger } }
    }
    try {
      task.replan = (await inspectReplan(task, options))?.hint
      if (task.replan?.reviewOnly) task.replan.reviewers = reviewAlternates(task)
    } catch (error) {
      task.workspaceError = errorInfo(error).message
    }
    store.terminal?.restore(task)
    if (historyErrors.has(id)) task.orchestration.historyDegraded = true
    const tails = outputTails.get(id)
    if (tails)
      for (const call of task.orchestration.invocations) {
        const tail = tails.get(call.id)
        if (call.status === 'running' && tail?.length) call.terminal = tail.slice()
      }
    return {
      status: 200,
      body: {
        task: { ...publicTask(task), collaborationRecords: collaborationRecords(task.orchestration) },
      },
    }
  }

  return async function dispatchTasks(request: import('./services.mjs').RouteRequest) {
    const { method, pathname, input, actor, base } = request

    async function handleProgress(id: string) {
      if (method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', '仅支持读取任务进度。')
      if (actor !== 'local-user' && actor !== 'desktop') fail(403, 'LOCAL_ONLY', '会话任务进度仅供本机查看。')
      await open()
      const task = get(id)
      return {
        status: 200,
        body: executionProgress(task, task.orchestration.policy?.budgets.maxCost ? store.ledger(id) : []),
      }
    }
    async function dispatchTask() {
      const match = pathname.match(
        /^\/api\/orchestration\/tasks(?:\/([^/]+)(?:\/(approval|scope|resolve|select|test|pause|resume|recover|environment|replan|amend|cancel|reconcile|ledger|comparison|progress|grants(?:\/[^/]+\/revoke)?))?)?$/
      )
      if (!match) fail(404, 'NOT_FOUND', '编排接口不存在')
      const [, id, action] = match
      async function handleEnvironment() {
        if (actor !== 'local-user' && actor !== 'desktop') fail(403, 'LOCAL_ONLY', '环境检查只允许本机使用。')
        await open()
        const task = get(id),
          s = task.orchestration
        if (!s.project?.engineering) fail(400, 'INVALID_PROJECT', '需要工程任务。')
        const report = await environment(task.workspacePath, s.project, s.planning?.native)
        if (store.readHeader(id)?.orchestration.planHash !== s.planHash)
          fail(409, 'ORCHESTRATION_CONFLICT', '计划已更新，请重新检查。')
        return { status: 200, body: report }
      }
      if (id && action === 'progress') return handleProgress(id)
      if (method === 'GET' && id && action === 'environment') {
        return await handleEnvironment()
      }

      if (method === 'GET' && id && (!action || action === 'ledger' || action === 'comparison')) {
        return await handleLedger(id, action)
      }
      if (
        method !== 'POST' ||
        action === 'environment' ||
        action === 'ledger' ||
        action === 'comparison' ||
        (id && !action)
      )
        fail(405, 'METHOD_NOT_ALLOWED', '请求方法不支持')
      if (['resolve', 'scope'].includes(action) && actor !== 'desktop')
        fail(403, 'PROJECT_CONSENT', '请在桌面端裁决冲突。')
      if (!text(input?.idempotencyKey)) fail(400, 'MISSING_IDEMPOTENCY_KEY', '需要 idempotencyKey')

      return await commitCommand(request, id, action)
    }

    async function dispatchRegistryOrTask() {
      async function serveRegistry() {
        if (pathname === `${base}/registry`) await runtime.refresh(true)
        const entries = registry ? [...(await registry()), ...models, ...runtime.external] : agents
        return {
          status: 200,
          body: {
            features: {
              ...(memberHub && { coreOnly: true }),
              subtasks: required(env, 'env').NEKO_SUBTASKS_ENABLED === '1',
              dynamicMcp: !!mcp && !!required(env, 'env').NEKO_MCP_READ_TOOLS,
            },
            agents: memberRegistry(entries),
          },
        }
      }
      if (method === 'GET' && [`${base}/registry`, `${base}/registry/cached`].includes(pathname)) {
        return await serveRegistry()
      }
      if (method === 'GET' && pathname === `${base}/connections`) {
        const entries = connections ? await connections() : []
        const known = new Set(entries.map((c) => c.connectionId))
        const configured: import('./services.mjs').RouteConnection[] = models
          .filter((a) => !known.has(a.connectionId))
          .map((a) => ({
            connectionId: a.connectionId,
            providerId: a.providerId,
            displayName: a.displayName,
            ...(a.priced ? a.connection : {}),
            accessMode: a.accessMode ?? (a.metered ? 'api_key' : 'none'),
            authStatus: 'unknown',
          }))
        return {
          status: 200,
          body: {
            connections: [...entries, ...configured].map(
              ({
                connectionId,
                providerId,
                displayName,
                accessMode,
                authStatus,
                accountLabel,
                configVersion,
                accountKey,
              }) => ({
                connectionId,
                providerId,
                displayName,
                accessMode,
                authStatus,
                accountLabel,
                configVersion,
                accountKey,
              })
            ),
          },
        }
      }
      if (method === 'GET' && pathname === `${base}/tasks`) {
        await open()
        return { status: 200, body: { tasks: store.list() } }
      }
      const history = pathname.match(
        /^\/api\/orchestration\/tasks\/([\w-]+)\/terminal\/([\w-]+)(?:\/([1-9]\d{0,14}))?$/
      )
      async function applyHistoryGETActor(history: RegExpMatchArray) {
        await open()
        const [, id, callId, cursor] = history
        const task = get(id)
        const call = task.orchestration.invocations.find((c: { id: string }) => c.id === callId)
        if (!call) fail(404, 'CALL_NOT_FOUND', '找不到这次调用')
        const before = cursor ? Number(cursor) : undefined
        const tail = outputTails.get(id)?.get(callId)
        if (tail?.length) call.terminal = tail.slice()
        const body = store.terminal?.page(id, call, before) ?? historyPage(call, before)
        return { status: 200, body: { ...body, degraded: historyErrors.has(id) } }
      }
      if (history && method === 'GET' && actor === 'local-user') {
        return await applyHistoryGETActor(history)
      }
      const screenshot = pathname.match(
        /^\/api\/orchestration\/tasks\/([^/]+)\/screenshots\/(target|[a-f0-9]{64})$/
      )
      async function applyGETScreenshot(screenshot: RegExpMatchArray) {
        await open()
        if (screenshot[2] === 'target') {
          const task = get(screenshot[1]),
            s = task.orchestration
          const id = s.planning?.visual && s.context?.attachments?.[0]
          if (!id) fail(404, 'IMAGE_NOT_FOUND', '没有指定目标图')
          const [file] = await imagePaths({ id: task.id, workspacePath: path.dirname(dataFile) }, [id])
          const mime = id.endsWith('.jpg') ? 'jpeg' : path.extname(id).slice(1)
          return {
            status: 200,
            body: { image: `data:image/${mime};base64,${(await readFile(file)).toString('base64')}` },
          }
        }
        const bytes = store.image(screenshot[1], screenshot[2])
        if (!bytes) fail(404, 'IMAGE_NOT_FOUND', '未找到这次验收的截图')
        return {
          status: 200,
          body: { image: `data:image/jpeg;base64,${Buffer.from(bytes).toString('base64')}` },
        }
      }
      if (method === 'GET' && screenshot) {
        return await applyGETScreenshot(screenshot)
      }
      const delivery = pathname.match(/^\/api\/orchestration\/tasks\/([^/]+)\/git$/)
      async function applyDeliveryPOST(delivery: RegExpMatchArray) {
        if (actor !== 'local-user' && actor !== 'desktop') fail(403, 'LOCAL_ONLY', 'Git 交付仅供本机使用。')
        await open()
        const current = () => get(delivery[1])
        if (pending.has(delivery[1])) fail(409, 'WRITE_PENDING', '请先核对写回记录。')
        return {
          status: 200,
          body: await gitDelivery(current(), request.read('git'), {
            current,
            options,
            env,
          }),
        }
      }
      if (delivery && method === 'POST') {
        return await applyDeliveryPOST(delivery)
      }

      return await dispatchTask()
    }
    return await dispatchRegistryOrTask()
  }
}
