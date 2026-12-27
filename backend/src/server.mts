import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { getBridgeHealth } from './bridges.mts'
import type { createEcosystem } from './ecosystem.mts'
import { createExtensions } from './extensions.mts'
import {
  BACKEND_REVISION,
  CORS_HEADERS,
  readJson,
  sendError,
  sendJson,
  validateLocalRequest,
} from './httpTransport.mts'
import { localRoutes } from './localRoutes.mts'
import type { createMcpManager } from './mcpManager.mts'
import { createOrchestrationApi } from './orchestration/api.mts'
import { subscribeChannel } from './orchestration/channelStream.mts'
import { bailianResources } from './orchestration/ledger.mts'
import { projects } from './projects.mts'
import { required } from './required.mts'
import { sameSecret } from './runtimeSafety.mts'
import { importLegacySettings, settingsPaths } from './settings.mts'
import { createSkills } from './skills.mts'
import { DEFAULT_DATA_FILE, httpError, PROJECT_ROOT } from './store.mts'
import { tcpPort } from './tcpPort.mts'

export { BACKEND_REVISION }

function lazyArchive(dataFile: string) {
  type Archive = Awaited<ReturnType<typeof import('./archiveReader.mts').readTaskArchive>>
  let pending: Promise<Archive> | undefined
  const file = path.resolve(dataFile)
  const load = () => (pending ??= import('./archiveReader.mts').then((m) => m.readTaskArchive(file)))
  return {
    dataFile: file,
    load,
    get: async (id: string) => (await load()).get(id),
    list: async () => (await load()).list(),
    stageCounts: async () => (await load()).stageCounts(),
  }
}

function lazyMcp(dataFile: string, env: NodeJS.ProcessEnv): ReturnType<typeof createMcpManager> {
  let pending: Promise<ReturnType<typeof createMcpManager>> | undefined
  const readTools = (env.NEKO_MCP_READ_TOOLS ?? '').split(',').filter(Boolean)
  const load = () =>
    (pending ??= import('./mcpManager.mts').then((m) => m.createMcpManager(dataFile, { readTools })))
  return {
    file: `${dataFile}.mcp.json`,
    manage: async (input) => (await load()).manage(input),
    bindTask: async (input) => (await load()).bindTask(input),
    verifyTask: async (binding) => (await load()).verifyTask(binding),
    callTask: async (...args) => (await load()).callTask(...args),
    close: async () => (await pending)?.close(),
  }
}

// Configured ACP extensions must register before interrupted jobs are recovered.
function lazyEcosystem(options: Parameters<typeof createEcosystem>[0]) {
  type Host = ReturnType<typeof createEcosystem>
  let pending: Promise<Host> | undefined
  const load = () =>
    (pending ??= import('./ecosystem.mts').then(async (m) => {
      const host = m.createEcosystem(options)
      await host.start()
      return host
    }))
  return {
    async start() {
      if (
        existsSync(`${options.dataFile}.ecosystem.json`) ||
        existsSync(path.join(path.dirname(options.dataFile), 'local-settings.sqlite'))
      )
        await load()
    },
    desktop: async (input: Parameters<Host['desktop']>[0]) => (await load()).desktop(input),
    close: async () => (await pending)?.close(),
  }
}

export type OrchestrationOptions = Partial<Parameters<typeof createOrchestrationApi>[0]> & {
  pickAcp?: () => Promise<string | undefined>
  memberHub?: {
    file: string
    bind: (api: import('./orchestration/drivers/runtime.mts').MemberHooks) => void
    consume?: (id: string) => unknown
  }
}

export async function createRelayServer({
  port = Number(process.env.PORT || 3456),
  host = '127.0.0.1',
  dataFile = DEFAULT_DATA_FILE,
  projectRoot = PROJECT_ROOT,

  env = process.env,
  orchestration = {},
  worker,
  sessionToken,
}: {
  port?: number
  host?: string
  dataFile?: string
  projectRoot?: string
  seedDemo?: boolean
  sessionToken?: string
  env?: NodeJS.ProcessEnv
  orchestration?: OrchestrationOptions
  worker?: {
    listen: (handler: import('node:http').RequestListener) => import('node:http').Server
    authorize: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean
  }
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT 必须是 0 至 65535 之间的整数。')
  }

  if (!worker && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('本地接力服务仅支持回环地址。')
  }

  const clients = new Set<import('node:http').ServerResponse>()
  const responses = new Set<import('node:http').ServerResponse>()
  let stopping = false
  const resources =
    orchestration.resources ?? (env.NEKO_BAILIAN_ENABLED === '1' ? await bailianResources(env) : undefined)
  const quotaReads = new Map()
  async function taskSummaries() {
    const { body } = await core.handle('GET', '/api/orchestration/tasks')
    if (!Array.isArray(body.tasks)) throw Error('INVALID_TASK_LIST')
    return body.tasks as { status: string }[]
  }
  function readQuota(key: string, read: () => unknown) {
    if (!quotaReads.has(key)) {
      quotaReads.set(
        key,
        Promise.resolve()
          .then(read)
          .finally(() => quotaReads.delete(key))
      )
    }
    return quotaReads.get(key)
  }

  function broadcastEvent(eventName: unknown, payload: unknown) {
    const event = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`

    for (const response of clients) {
      if (response.destroyed || response.writableEnded) {
        clients.delete(response)
        continue
      }

      try {
        response.write(event)

        if (response.writableLength > 8 * 1024 * 1024) {
          clients.delete(response)
          response.destroy()
        }
      } catch {
        clients.delete(response)
        response.destroy()
      }
    }
  }

  const store = lazyArchive(dataFile)

  const projectBook = projects(store)
  // The extension gets counts only, after the existing permission check.
  const extensions = createExtensions(store, async () => {
    const tasks = await taskSummaries()

    const counts: Record<string, number> = { ...(await store.stageCounts()), coreFinished: 0 }
    for (const { status } of tasks) {
      if (status === 'failed') counts.FAILED++
      else if (
        ['queued', 'planning', 'running', 'verifying', 'testing', 'reconnecting', 'cancelling'].includes(
          status
        )
      )
        counts.NEKO_WORKING++
      else if (['completed', 'cancelled', 'rejected'].includes(status)) counts.coreFinished++
      else counts.IN_REVIEW++
    }
    return counts
  })
  const mcp = lazyMcp(store.dataFile, env)
  const skills = createSkills(store, (id) => workspaceTask(id))
  const ecosystem =
    orchestration.pickAcp &&
    lazyEcosystem({
      dataFile: store.dataFile,
      pickProgram: orchestration.pickAcp,
      onAgents: (entries: import('./orchestration/drivers/runtime.mts').Driver[]) => core.setAcp(entries),
      async counts() {
        const tasks = await taskSummaries()
        const totals = await store.stageCounts()
        const sum = (names: string[]) => names.reduce((n, name) => n + (totals[name] ?? 0), 0)
        return {
          total: Object.values(totals).reduce((a, b) => a + b, 0) + tasks.length,
          running:
            sum(['NEKO_WORKING', 'GPT_WORKING']) +
            tasks.filter((t: { status: string }) =>
              ['planning', 'running', 'testing', 'verifying', 'queued'].includes(t.status)
            ).length,
          waiting:
            sum(['WAITING_HANDOFF_APPROVAL', 'SELECT_LANE', 'IN_REVIEW']) +
            tasks.filter(
              (t: { status: string }) => t.status.startsWith('awaiting_') || t.status === 'needs_revision'
            ).length,
          failed: sum(['FAILED']) + tasks.filter((t: { status: string }) => t.status === 'failed').length,
        }
      },
    })
  const fileOptions = {
    includeOutputs: orchestration.fileOptions?.includeOutputs,
    protectedPaths: [
      store.dataFile,
      ...settingsPaths(store.dataFile, projectBook.file),
      ...(orchestration.memberHub
        ? [orchestration.memberHub.file, `${orchestration.memberHub.file}.tmp`]
        : []),
      ...['', '-wal', '-shm', '-journal'].map((suffix) =>
        path.join(path.dirname(dataFile), `orchestration.sqlite${suffix}`)
      ),
    ],
  }
  const core = createOrchestrationApi({
    ...orchestration,
    legacyTask: async () => (await store.load()).get,
    cardsAllowed: () => extensions.cardsAllowed(),
    mcp,
    skills,
    resources,
    fileOptions,
    projectBook,
    env,
    dataFile,
    broadcast: broadcastEvent,
  })

  // Only explicitly shared tools resolve both kinds of task. Workflow commands stay separate.
  const workspaceTask = (id: string) => (id.startsWith('core-') ? core.workspace(id) : store.get(id))

  const privateStreams = new Set<import('node:http').ServerResponse>()
  function subscribe(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse
  ) {
    response.writeHead(200, {
      ...CORS_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })

    response.flushHeaders()
    response.write(': connected\n\n')

    clients.add(response)
    // Register and take the initial state synchronously so no turn can slip
    // between a reconnect and the first channel delta.
    response.write(`event: relay_state\ndata: ${JSON.stringify({ snapshot: core.runningRelays() })}\n\n`)

    const cleanup = () => {
      clients.delete(response)
    }

    response.on('close', cleanup)
    response.on('error', cleanup)
    request.on('aborted', cleanup)
  }

  const heartbeat = setInterval(() => {
    for (const response of clients) {
      if (response.destroyed || response.writableEnded) {
        clients.delete(response)
        continue
      }

      try {
        response.write('event: neko_heartbeat\ndata: {}\n\n')
        if (response.writableLength > 8 * 1024 * 1024) {
          clients.delete(response)
          response.destroy()
        }
      } catch {
        clients.delete(response)
        response.destroy()
      }
    }
  }, 15000)

  heartbeat.unref()

  const serveLocal = localRoutes({
    workspace: { workspaceTask, projectBook, store, projectRoot, fileOptions },
    tools: { mcp, skills, extensions },
    host: { readQuota, subscribe, worker, env },
  })
  async function handleRequest(
    request: import('node:http').IncomingMessage,
    response: import('node:http').ServerResponse
  ) {
    for (const [key, value] of Object.entries(CORS_HEADERS)) {
      response.setHeader(key, value)
    }

    response.setHeader('X-Frame-Options', 'DENY')
    response.setHeader('Content-Security-Policy', "frame-ancestors 'none'")
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'no-referrer')
    if (worker) {
      if (!worker.authorize(request, response)) return
    } else validateLocalRequest(request)
    const origin = request.headers.origin
    function applyWorkerOrigin() {
      if (
        ![
          `http://${request.headers.host}`,
          ...(!sessionToken && env.NEKO_DEV_CORS === '1'
            ? ['http://localhost:5173', 'http://127.0.0.1:5173']
            : []),
        ].includes(origin ?? '')
      )
        throw httpError(403, '仅支持当前工坊或本地开发页面。')
      response.setHeader('Access-Control-Allow-Origin', origin ?? '')
    }
    if (!worker && origin) {
      applyWorkerOrigin()
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      response.end()
      return
    }

    const url = new URL(request.url ?? '/', 'http://localhost')
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    const method = request.method ?? ''
    if (
      !worker &&
      pathname.startsWith('/api/') &&
      !(!sessionToken || sameSecret(request.headers['x-neko-session'], sessionToken))
    )
      throw httpError(401, '请从当前桌面窗口访问。')
    if (method === 'GET' && pathname === '/api/events' && clients.size >= 32)
      throw httpError(429, '实时连接已达上限。')

    const feed = pathname.match(/^\/api\/orchestration\/channels\/([\w-]+)\/events$/)
    async function applyFeedWorkerGET() {
      if (privateStreams.size >= 32) throw httpError(429, '会话实时连接已达上限。')
      const source = await core.channelFeed(required(feed, 'feed')[1])
      if (response.destroyed) return
      if (stopping) return sendJson(response, 503, { code: 'CLOSING', error: '服务正在关闭。' })
      privateStreams.add(response)
      response.once('close', () => privateStreams.delete(response))
      subscribeChannel(response, source, request.headers['last-event-id'])
      return
    }
    if (feed && !worker && method === 'GET') {
      return await applyFeedWorkerGET()
    }
    async function serveApiOrchestration() {
      if (
        worker &&
        (pathname.endsWith('/room') ||
          ['/api/orchestration/preferences', '/api/orchestration/ui-record'].includes(pathname) ||
          pathname.startsWith('/api/orchestration/channels'))
      )
        throw httpError(403, '工友群仅供本机使用。')
      response.setHeader('Cache-Control', 'no-store')
      if (method === 'POST' && request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        throw httpError(415, '编排命令需要 JSON。')
      }
      const result = await core.handle(
        method,
        pathname,
        method === 'POST' ? await readJson(request) : undefined
      )
      return sendJson(response, result.status, result.body)
    }
    if (pathname.startsWith('/api/orchestration/')) {
      return await serveApiOrchestration()
    }
    return serveLocal({ request, response, method, pathname, url })
  }

  const server = (worker?.listen ?? http.createServer)((request, response) => {
    if (stopping) {
      response.shouldKeepAlive = false
      return sendJson(response, 503, { code: 'CLOSING', error: '服务正在关闭。' })
    }
    responses.add(response)
    response.once('close', () => responses.delete(response))
    handleRequest(request, response).catch((error) => {
      sendError(response, error)
    })
  })

  server.requestTimeout = 600000
  server.headersTimeout = 15000
  server.keepAliveTimeout = 5000

  server.on('clientError', (_error, socket) => {
    if (!socket.writable) {
      socket.destroy()
      return
    }

    socket.end(
      'HTTP/1.1 400 Bad Request\r\n' +
        'Access-Control-Allow-Methods: GET, POST, PATCH, DELETE, OPTIONS\r\n' +
        'Access-Control-Allow-Headers: Content-Type\r\n' +
        'Connection: close\r\n' +
        'Content-Length: 0\r\n\r\n'
    )
  })

  function releaseResources() {
    if (stopping) return
    stopping = true
    for (const response of responses) response.shouldKeepAlive = false
    // A room request can be waiting for a provider until its signal is aborted.
    // Start cancellation before waiting for HTTP to drain. core.close() keeps
    // SQLite open through settlement of all accepted routes, including unknowns.
    void Promise.allSettled([core.close(), ecosystem?.close(), mcp.close()])

    clearInterval(heartbeat)

    for (const response of clients) {
      response.end()
    }

    clients.clear()
    for (const response of privateStreams) response.end()
    privateStreams.clear()
  }

  server.once('close', releaseResources)

  const nativeClose = server.close.bind(server)

  server.close = function close(callback) {
    releaseResources()
    return nativeClose(callback)
  }

  let closing: Promise<void> | undefined
  function shutdown() {
    closing ??= drain()
    return closing
  }
  async function drain() {
    releaseResources()

    if (server.listening) {
      await new Promise((resolve, reject) => {
        nativeClose((error) => {
          if (error) reject(error)
          else resolve(undefined)
        })

        server.closeIdleConnections()
      })
    }

    await Promise.allSettled([mcp.close(), core.idle(), ecosystem?.close()])
  }

  await new Promise((resolve, reject) => {
    function onError(error: unknown) {
      server.off('listening', onListening)
      releaseResources()
      reject(error)
    }

    function onListening() {
      server.off('error', onError)
      resolve(undefined)
    }

    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })

  // Only the embedded desktop host can access this handle.
  async function maintenanceIdle() {
    const tasks = await taskSummaries()
    if (
      core.roomBusy() ||
      tasks.some((t: { status: string }) =>
        ['running', 'planning', 'testing', 'verifying', 'queued', 'reconnecting', 'cancelling'].includes(
          t.status
        )
      )
    )
      throw Error('请先暂停或结束正在执行的任务，再进行版本或数据切换。')
  }
  async function workspaceDirectory(id: string, callId: string) {
    if (!callId) return (await workspaceTask(id)).workspacePath
    if (!id.startsWith('core-') || typeof callId !== 'string' || !/^[-\w]{1,160}$/.test(callId))
      throw Error('成员工作区无效')
    return core.terminalDirectory(id, callId)
  }

  // Resume the existing task store after the listener owns its port, even with no UI connected.
  try {
    await importLegacySettings({ projectBook, extensions, skills, mcp })
    await ecosystem?.start()
    await core.start()
  } catch (error) {
    await shutdown()
    throw error
  }
  return Object.assign(server, {
    shutdown,
    maintenanceIdle,
    workspaceDirectory,
    desktopExtensions: ecosystem?.desktop,
    desktopPhone: core.desktopPhone,
    desktopProject: core.desktopProject,
  })
}

async function main() {
  const server = await createRelayServer()
  const port = tcpPort(server)

  console.log('')
  console.log('🐾 neko')
  console.log('   Backend v1.0.0 · Node.js Native ESM')
  console.log(`   REST API  http://localhost:${port}/api`)
  console.log(`   SSE       http://localhost:${port}/api/events`)
  console.log(`   Health    http://localhost:${port}/api/health`)
  console.log(`   Storage   ${DEFAULT_DATA_FILE}`)
  console.log(`   Neko      ${getBridgeHealth().neko.mode}`)
  console.log('   仅供受信任的本机工作台使用，请勿通过代理暴露至公网。')
  console.log('')

  let stopping = false

  async function stop() {
    if (stopping) return

    stopping = true
    console.log('\n[Relay] 正在关闭服务……')

    try {
      await server.shutdown()
      console.log('[Relay] 服务已关闭。')
    } catch (error) {
      console.error('[Relay] 关闭失败：', error)
      process.exitCode = 1
    }
  }

  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

const isDirectExecution =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectExecution) {
  main().catch((error) => {
    console.error('[Relay] 启动失败：', error.message)

    if (error.code === 'EADDRINUSE') {
      console.error('[Relay] 端口已被占用，可通过 PORT 环境变量指定其他端口。')
    }
    process.exitCode = 1
  })
}
