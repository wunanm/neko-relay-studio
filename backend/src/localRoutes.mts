import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ArchiveTask } from './archiveReader.mjs'

type LocalServices = {
  workspace: {
    workspaceTask: (id: string) => Promise<ArchiveTask> | ArchiveTask
    projectBook: ReturnType<typeof import('./projects.mjs').projects>
    store: Awaited<ReturnType<typeof import('./archiveReader.mjs').readTaskArchive>>
    projectRoot: string
    fileOptions: { protectedPaths?: string[] }
  }
  tools: {
    mcp: ReturnType<typeof import('./mcpManager.mjs').createMcpManager>
    skills: ReturnType<typeof import('./skills.mjs').createSkills>
    extensions: ReturnType<typeof import('./extensions.mjs').createExtensions>
  }
  host: {
    env: NodeJS.ProcessEnv
    worker?: unknown
    subscribe: (request: IncomingMessage, response: ServerResponse) => void
    readQuota: <T>(key: string, read: () => Promise<T>) => Promise<T>
  }
}

import path from 'node:path'
import { validateRequest } from '../../packages/protocol/runtime.mjs'
import { agents, catModels, nekoQuotaDetailed } from './agents.mjs'
import { billing } from './billing.mjs'
import { getBridgeHealth, loadAvailableModels } from './bridges.mjs'
import { readWorkspaceText, validateWorkspaceFile } from './handoffBuilder.mjs'
import { BACKEND_REVISION, decodePathPart, readJson, sendJson } from './httpTransport.mjs'
import { kimiReady } from './kimi.mjs'
import { manage, upload } from './library.mjs'
import { accountQuota } from './limits.mjs'
import {
  listWorkspaceTree,
  openLocalTarget,
  pickDirectoryDialogWin32,
  tryServeFrontendStatic,
} from './localExplorer.mjs'
import { decodeImage, saveImage } from './media.mjs'
import { collectHistory } from './performance.mjs'
import { acpReady, nekoAcpReady } from './protocol.mjs'
import { enumField, optionalString, requiredString } from './requestFields.mjs'
import { assign, readings } from './schedule.mjs'
import { httpError } from './store.mjs'
import { checkProxy, fishAvailable, proxyPort } from './team.mjs'
import { computeUnifiedDiff } from './workspaceDiff.mjs'
export function localRoutes({ workspace, tools, host }: LocalServices) {
  const { workspaceTask, projectBook, store, projectRoot, fileOptions } = workspace
  const { mcp, skills, extensions } = tools
  const { readQuota, subscribe, worker, env } = host
  return async function local({
    request,
    response,
    method,
    pathname,
    url,
  }: {
    request: IncomingMessage
    response: ServerResponse
    method: string
    pathname: string
    url: URL
  }) {
    async function bodyForRoute() {
      const body = await readJson(request)
      validateRequest(method, pathname, body)
      return body
    }
    async function operation() {
      const body = await bodyForRoute()
      if (typeof body.op !== 'string') throw httpError(400, '缺少操作类型')
      return { ...body, op: body.op }
    }
    async function dispatchWorkspaceTools() {
      const match = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/([^/]+))?$/)

      if (!match) {
        throw httpError(404, '接口不存在。')
      }

      const taskId = decodePathPart(match[1])
      const action = match[2] || ''

      function workspaceRoot(task: ArchiveTask, laneId: string | null) {
        if (!laneId) return task.workspacePath
        const lane = task.lanes?.find((item: { id: string }) => item.id === laneId)
        if (!lane?.workspacePath) throw httpError(404, '赛道工作区不存在。')
        return lane.workspacePath
      }
      if (method === 'GET' && ['file', 'diff', 'tree'].includes(action)) {
        const task = await workspaceTask(taskId)
        const rootDir = workspaceRoot(task, url.searchParams.get('laneId'))
        if (action === 'file') {
          const relative = url.searchParams.get('path') ?? ''
          return sendJson(response, 200, await readWorkspaceText(rootDir, relative, fileOptions))
        }
        if (action === 'diff') return sendJson(response, 200, await computeUnifiedDiff(rootDir, fileOptions))
        return sendJson(response, 200, await listWorkspaceTree(rootDir, task.artifacts))
      }

      if (method !== 'POST') {
        throw httpError(405, '该接口不支持当前请求方法。')
      }

      const body = await bodyForRoute()
      if (action === 'attachments') {
        const saved = await saveImage(await workspaceTask(taskId), decodeImage(body.data))
        sendJson(response, 201, saved)
        return
      }

      async function handleLimits() {
        const task = await workspaceTask(taskId)
        const port = proxyPort(task.proxyPort ?? 0)
        // Legacy clients still request all sections in one response.
        const sections: Record<string, () => Promise<unknown>> = {
          codex: () => readQuota(`codex/${port}`, () => accountQuota(port)),
          neko: async () => {
            const info = await readQuota(`neko/${port}`, () => nekoQuotaDetailed(port))
            return { neko: info.text, nekoSource: info.source, nekoAt: info.observedAt }
          },
          money: async () => ({ money: await billing(body.force === true) }),
          history: async () => ({
            retroUsage: await projectBook.usage(task).catch(() => []),
            performance: collectHistory(store.list()),
          }),
        }
        const key = body.section
        if (key !== undefined && (typeof key !== 'string' || !Object.hasOwn(sections, key)))
          throw httpError(400, '未知额度来源')
        const parts = typeof key === 'string' ? [sections[key]] : Object.values(sections)
        const values = await Promise.all(parts.map((read) => read()))
        sendJson(response, 200, Object.assign({ taskId }, ...values))
        return
      }
      if (action === 'limits') {
        return await handleLimits()
      }
      async function handleOpen() {
        const task = await workspaceTask(taskId)
        const laneId = optionalString(body.laneId, 'laneId', 100)
        const rootDir = workspaceRoot(task, laneId)
        const relPath = optionalString(body.relPath, 'relPath', 2000)
        const mode = enumField(body.mode, ['explorer', 'terminal', 'editor'], 'mode', 'explorer')
        const res = await openLocalTarget({
          workspacePath: rootDir,
          relPath,
          mode,
        })
        sendJson(response, 200, res)
        return
      }
      if (action === 'open') {
        return await handleOpen()
      }
      throw httpError(404, '任务操作不存在。')
    }

    async function dispatchWorkspace() {
      if (method === 'GET' && !pathname.startsWith('/api')) {
        const served = await tryServeFrontendStatic(projectRoot, pathname, response)
        if (served) return
      }

      if (method === 'POST' && pathname === '/api/fs/pick-directory') {
        const selected = await pickDirectoryDialogWin32()
        sendJson(response, 200, { path: selected })
        return
      }

      async function serveModelStatus() {
        if (method === 'GET' && pathname === '/api/health') {
          sendJson(response, 200, {
            ok: true,
            service: 'neko-gpt-relay-backend',
            version: '1.0.0',
            revision: BACKEND_REVISION,
            ...(!!worker && { worker: true }),
            bridges: {
              ...getBridgeHealth(env),
              neko: {
                ...getBridgeHealth(env).neko,
                configured: getBridgeHealth(env).neko.connected,
                connected: getBridgeHealth(env).neko.connected,
                lastRpc: null,
              },
            },
          })

          return true
        }

        if (method === 'POST' && pathname === '/api/check-bridge') {
          const body = await bodyForRoute()
          await checkProxy(proxyPort(body.proxyPort))
          sendJson(response, 200, {
            dsh: await fishAvailable().then(
              () => true,
              () => false
            ),
          })
          return true
        }
        if (method === 'POST' && pathname === '/api/cat-models') {
          const body = await bodyForRoute()
          sendJson(response, 200, { models: await catModels(proxyPort(body.proxyPort)) })
          return true
        }
      }
      if (await serveModelStatus()) return

      async function serveApiAssign() {
        const body = await bodyForRoute()
        if (typeof body.command !== 'string' || body.command.length > 6000 || !Array.isArray(body.files))
          throw httpError(400, '请填写任务')
        if (!Array.isArray(body.pool)) throw httpError(400, '请选择可识别的成员')
        const { command, files, pool, difficulty = 'auto', proxyPort: port } = body
        if (typeof difficulty !== 'string') throw httpError(400, '无效难度')
        sendJson(
          response,
          200,
          assign(
            { command, files, pool, difficulty },
            await readings(proxyPort(port), fishAvailable),
            store.list()
          )
        )
        return
      }
      if (method === 'POST' && pathname === '/api/assign') {
        return await serveApiAssign()
      }
      if (method === 'GET' && pathname === '/api/models') {
        const catalog = await loadAvailableModels()
        sendJson(response, 200, {
          ...catalog,
          agents: {
            kimi: kimiReady(),
            acp: acpReady(),
            nekoAcp: nekoAcpReady(),
            ...(await agents()),
            dsh: !!(await fishAvailable().catch(() => null)),
          },
        })
        return
      }

      if (method === 'GET' && pathname === '/api/events') {
        subscribe(request, response)
        return
      }

      if (method === 'GET' && pathname === '/api/tasks') {
        sendJson(response, 200, {
          tasks: store.list().map((task) => ({ ...task, legacyArchive: true })),
        })

        return
      }

      // A newly selected workspace has no task ID until the command is submitted.
      async function serveApiWorkspaceTree() {
        const input = requiredString((await bodyForRoute()).workspacePath, 'workspacePath', 4096)
        if (
          !path.isAbsolute(input) ||
          /^[/\\]{2}/.test(input) ||
          path.resolve(input) === path.parse(input).root
        )
          throw httpError(400, '请选择本地项目目录')
        await validateWorkspaceFile(input, 'neko-tree-probe')
        sendJson(response, 200, await listWorkspaceTree(input))
        return
      }
      if (method === 'POST' && pathname === '/api/workspace/tree') {
        return await serveApiWorkspaceTree()
      }

      return await dispatchWorkspaceTools()
    }

    async function dispatchLocalApi() {
      const legacyId = pathname.match(/^\/api\/tasks\/([^/]+)/)?.[1]
      if (
        method === 'POST' &&
        pathname === '/api/tasks' &&
        request.headers['content-type']?.split(';')[0].trim() !== 'application/json'
      )
        throw httpError(415, '需要 JSON。')
      const writingCoreTask = legacyId && method !== 'GET' && decodePathPart(legacyId).startsWith('core-')
      if (method !== 'GET' && !writingCoreTask && (pathname === '/api/tasks' || legacyId)) {
        return sendJson(response, 409, {
          code: 'LEGACY_READ_ONLY',
          error: '旧任务已归档，请从原需求新建任务。',
        })
      }
      if (writingCoreTask) {
        if (method === 'POST' && pathname.endsWith('/chat')) throw httpError(410, '任务咨询已迁入工友群。')
        const tool = /^\/api\/tasks\/[^/]+\/(?:attachments|limits|open)$/
        if (method !== 'POST' || !tool.test(pathname)) {
          return sendJson(response, 409, { code: 'LEGACY_WRITE_BLOCKED', error: '请通过编排接口修改该任务' })
        }
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
          throw httpError(415, '工作台操作需要 JSON。')
        }
      }

      return await dispatchTools()
    }
    async function dispatchTools() {
      async function manageMcp() {
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json')
          throw httpError(415, 'MCP 请求需要 JSON。')
        response.setHeader('Cache-Control', 'no-store')
        return sendJson(response, 200, await mcp.manage(await operation()))
      }
      if (pathname === '/api/mcp' && method === 'POST') {
        return await manageMcp()
      }
      async function manageSkills() {
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json')
          throw httpError(415, '技能请求需要 JSON。')
        response.setHeader('Cache-Control', 'no-store')
        return sendJson(response, 200, await skills.manage(await operation()))
      }
      if (pathname === '/api/skills' && method === 'POST') {
        return await manageSkills()
      }
      if (pathname === '/api/extensions' && method === 'GET') {
        response.setHeader('Cache-Control', 'no-store')
        return sendJson(response, 200, await extensions.list())
      }
      if (pathname === '/api/extensions' && method === 'POST') {
        if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json')
          throw httpError(415, '扩展请求需要 JSON。')
        const input = await operation()
        if (!('id' in input) || typeof input.id !== 'string') throw httpError(400, '扩展编号无效')
        return sendJson(response, 200, await extensions.execute({ ...input, id: input.id }))
      }

      async function serveApiLibrary() {
        if (request.headers['content-type']?.startsWith('application/octet-stream')) {
          let opts: Parameters<typeof upload>[1] | undefined
          try {
            opts = JSON.parse(url.searchParams.get('options') ?? '')
          } catch {}
          if (!opts) throw httpError(400, '缺少上传信息')
          const stop = new AbortController()
          response.once('close', () => stop.abort())
          sendJson(response, 201, await upload(request, opts, stop.signal))
        } else {
          const { workspace, id, op, scope, models, taskId, entry } = await bodyForRoute()
          sendJson(response, 200, await manage({ workspace, id, op, scope, models, taskId, entry }))
        }
        return
      }
      if (method === 'POST' && pathname === '/api/library') {
        return await serveApiLibrary()
      }

      return await dispatchWorkspace()
    }
    return await dispatchLocalApi()
  }
}
