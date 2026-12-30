import type { DraftInput } from '../../contracts.mjs'
import type { RouteServices } from './services.mjs'

type Book = ReturnType<typeof import('../../projects.mts').projects>
type MemoryRequest = Parameters<Book['memory']>[1] & { taskId?: string }

import { statSync } from 'node:fs'
import path from 'node:path'
import type { JobRecord } from '../../contracts.mjs'
import { validateWorkspaceFile } from '../../handoffBuilder.mts'
import { required } from '../../required.mts'
import { projectTargets, requestedAdapter, usesProjectTests } from '../adapterCatalog.mts'
import { checkEnvironment } from '../environment.mts'
import { checkDiscovery } from '../exploration.mts'
import { previewWriteback } from '../incremental.mts'
import { verifyContributors } from '../merge.mts'
import { verifyNativeProject } from '../native.mts'
import { planDigest } from '../planner.mts'
import { checkBaseline, names } from '../project.mts'
import { explore } from '../projectContext.mts'
import { inspectProject } from '../projectInspection.mts'
import { resolveScripts, scriptCatalog } from '../projectScripts.mts'
import { prepareLockedPython } from '../pythonLock.mts'
import { reviewSettings } from '../reviewBatches.mts'
import { scopePreview } from '../scopeReview.mts'
import { fail, hash, text } from '../taskDefinition.mts'
import { typePreview } from '../typePreview.mts'

export function projectServices({
  pythonExecutable,
  pythonWheels,
  browser,
  options,
  nativeHome,
  projectBook,
  open,
  get,
  env,
  route,
}: {
  pythonExecutable?: string
  pythonWheels?: string
  browser?: object
  options: RouteServices['host']['options']
  nativeHome: string
  projectBook?: Book
  open: () => Promise<unknown>
  get: (id: string) => JobRecord
  env: NodeJS.ProcessEnv
  route: (
    method: string,
    url: string,
    input: Record<string, unknown> | undefined,
    actor: string
  ) => Promise<unknown>
}) {
  const pythonAvailable = () => {
    try {
      return (
        typeof pythonExecutable === 'string' &&
        path.isAbsolute(pythonExecutable) &&
        !!statSync(pythonExecutable, { throwIfNoEntry: false })?.isFile()
      )
    } catch {
      return false
    }
  }
  const inspect = (root: string) =>
    inspectProject(root, options, {
      pythonConfigured: pythonAvailable(),
      pytestConfigured: !!pythonWheels && pythonAvailable(),
      browser: !!browser,
    })
  const environment = (
    root: string,
    project:
      | Parameters<typeof checkEnvironment>[0]['project']
      | import('../../contracts.mjs').JobState['planning']
      | import('../../contracts.mjs').JobState['project'],
    native: boolean,
    signal?: AbortSignal
  ) =>
    checkEnvironment({
      root,
      project: project as Parameters<typeof checkEnvironment>[0]['project'],
      native,
      signal,
      pythonExecutable,
      pythonWheels,
      browser,
      options,
    })
  async function preview(root: string, request: DraftInput['planning'] = {}) {
    await validateRoot(root)
    if (!request || typeof request !== 'object' || Array.isArray(request))
      fail(400, 'INVALID_PROJECT', '工程设置无效。')

    const project: {
      files: string[]
      references: string[]
      test?: string
      generateTests: boolean
      pytest?: boolean
      python: boolean
      projectTests?: ReturnType<typeof projectTargets>
      live?: Awaited<ReturnType<typeof resolveScripts>>
    } = {
      files: names(request.files ?? [], !!reviewSettings(request)),
      references: names(request.references ?? []),
      test: request.test ? names([request.test])[0] : undefined,
      generateTests: !request.test && !request.pytest && !usesProjectTests(request.adapter),
      ...(request.pytest === true && { pytest: true }),
      python: request.adapter === 'python' || request.python === true,
    }
    if (usesProjectTests(request.adapter)) {
      const settings = { ...request, files: project.files }
      requestedAdapter(settings, pythonAvailable())
      project.projectTests = projectTargets(settings)
    } else if (
      request.targets !== undefined ||
      (request.adapter !== undefined && !['python', 'node'].includes(request.adapter))
    )
      fail(400, 'UNSUPPORTED_ADAPTER', '暂不支持此工程验收方式。')
    if (request.live) project.live = await resolveScripts(root, request.live, options)
    if (!project.projectTests && (project.pytest || !project.python || request.adapter === 'node'))
      requestedAdapter(
        { ...project, adapter: request.adapter, python: request.python, native: request.native },
        pythonAvailable()
      )
    if (project.python && (project.live || project.test || project.files.some((f) => !/\.py$/i.test(f))))
      fail(400, 'INVALID_ADAPTER', 'Python 函数验收需要纯 Python 文件范围。')
    return environment(root, project, request.native === true)
  }

  async function checkCheckpoint(task: JobRecord) {
    const s = task.orchestration
    if (s.plan && planDigest(s, hash) !== s.planHash)
      fail(409, 'ORCHESTRATION_CONFLICT', '已确认的计划发生变化')
    verifyContributors(s, hash)
    if (s.project?.baseline) await checkBaseline(task, options)
    if (s.project?.nativeBase) await verifyNativeProject(nativeHome, task, 'checkpoint')
    if (s.planning?.discovery) await checkDiscovery(task.workspacePath, s.planning.discovery, options)
  }

  async function memory(root: string, body: MemoryRequest) {
    if (!projectBook) fail(503, 'MEMORY_UNAVAILABLE', '项目记忆暂不可用')
    let source: ReturnType<import('./services.mjs').RouteServices['session']['get']> | undefined
    if (body.taskId) {
      await open()
      source = get(body.taskId)
      if (path.relative(path.resolve(source.workspacePath), path.resolve(root)) !== '')
        fail(409, 'MEMORY_PROJECT', '请在原任务的项目中采纳约定。')
    }
    return projectBook.memory(root, body, source)
  }

  async function snapshotMemory(input: {
    memory?: { ids: string[]; version: number }
    workspacePath: string
  }) {
    const { ids, version } = input.memory ?? {}
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 8 ||
      !ids.every(text) ||
      new Set(ids).size !== ids.length
    )
      fail(400, 'INVALID_MEMORY', '请选择本次需要的项目约定。')
    const book = await memory(input.workspacePath, { action: 'list' })
    const notes = ids.map((id: string) => book.notes.find((note: { id: string }) => note.id === id))
    if (book.version !== version || notes.some((n: unknown) => !n))
      fail(409, 'MEMORY_CHANGED', '项目记忆已变化，请刷新后重新选择。')
    return { version, notes: notes.map((note) => required(note, 'note')) }
  }

  async function validateRoot(root: string) {
    if (
      !text(root) ||
      !path.isAbsolute(root) ||
      /^[/\\]{2}/.test(root) ||
      path.resolve(root) === path.parse(root).root
    ) {
      fail(400, 'INVALID_WORKSPACE', '请选择本地项目目录')
    }
    await validateWorkspaceFile(root, 'neko-tree-probe')
  }

  async function writebackPreview(id: string | undefined, body?: Record<string, unknown>) {
    await open()
    const current = get(required(id, 'id'))
    const state = current.orchestration
    if (
      state.status !== 'awaiting_merge_approval' ||
      !state.project?.baseline ||
      !state.documents ||
      current.updatedAt !== body?.expectedUpdatedAt ||
      body?.subjectHash !== state.subjectHash ||
      hash(state.documents) !== state.subjectHash
    )
      fail(409, 'ORCHESTRATION_CONFLICT', '任务已更新，请刷新后再核对。')
    if (state.planning?.native) await verifyNativeProject(nativeHome, current, 'writeback')
    const { pending, review, revisions, diskHash, batches } = await previewWriteback(
      current,
      options,
      body?.choices,
      body?.diskHash
    )
    return { pending, review, revisions, diskHash, batches }
  }

  async function desktopProject({
    action,
    root = undefined,
    id = undefined,
    body = undefined,
  }: {
    action: string
    root?: string
    id?: string
    body?: Record<string, unknown>
  }) {
    if (action === 'launch') {
      return (
        (await route('POST', '/api/orchestration/tasks', { ...body, launch: 'first-plan' }, 'desktop')) as {
          body: object
        }
      ).body
    }
    if (action === 'preparePython') {
      if (!root) fail(400, 'INVALID_WORKSPACE', '请选择本地项目目录')
      await validateRoot(root)
      if (!pythonAvailable() || !pythonWheels || env.NEKO_PYTHON_PREPARE === '0')
        throw Error('请先配置可信解释器和项目外的 wheel 目录。')
      return prepareLockedPython(
        { root, options, pythonExecutable, pythonWheels, env, signal: AbortSignal.timeout(300000) },
        body
      )
    }
    if (['environment', 'inspect', 'catalog'].includes(action) && !root)
      fail(400, 'INVALID_WORKSPACE', '请选择本地项目目录')
    if (action === 'environment') return preview(required(root, 'workspacePath'), body)
    if (action === 'inspect') return inspect(required(root, 'workspacePath'))
    if (action === 'catalog') return scriptCatalog(required(root, 'workspacePath'), options)
    if (action === 'typePreview') {
      await open()
      const key = required(id, 'id')
      return typePreview(get(key), body, nativeHome, () => get(key), hash)
    }
    if (action === 'writebackPreview') return writebackPreview(id, body)
    if (action === 'scopePreview') {
      await open()
      const current = get(required(id, 'id'))
      await checkCheckpoint(current)
      return scopePreview(nativeHome, current, hash)
    }
    if (
      !['approval', 'test', 'resolve', 'scope'].includes(action) ||
      typeof id !== 'string' ||
      !/^[\w-]+$/.test(id)
    )
      throw Error('验收请求无效')
    return (
      (await route('POST', `/api/orchestration/tasks/${id}/${action}`, body, 'desktop')) as { body: object }
    ).body
  }

  return {
    pythonAvailable,
    environment,
    preview,
    inspect,
    checkCheckpoint,
    validateRoot,
    memory,
    snapshotMemory,
    desktopProject,
  }
}

export function projectRoutes(
  services: import('./services.mjs').RouteServices,
  next: import('./services.mjs').Dispatch
) {
  const {
    host: { env, options },
    session: { open, store, isClosed },
    project: { validateRoot, preview, inspect, memory },
  } = services
  return async function dispatchProjects(request: import('./services.mjs').RouteRequest) {
    const { method, pathname, actor, base } = request

    async function serveProjectEnvironment() {
      if (actor !== 'local-user' && actor !== 'desktop') fail(403, 'LOCAL_ONLY', '环境检查只允许本机使用。')
      const input = request.read('environment')
      return { status: 200, body: await preview(input.workspacePath, input.planning) }
    }
    if (pathname === `${base}/project/environment` && method === 'POST') {
      return await serveProjectEnvironment()
    }
    async function serveProjectInspect() {
      if (actor !== 'local-user' && actor !== 'desktop') fail(403, 'LOCAL_ONLY', '工程识别只允许本机使用。')
      return { status: 200, body: await inspect(request.read('inspect').workspacePath) }
    }
    if (pathname === `${base}/project/inspect` && method === 'POST') {
      return await serveProjectInspect()
    }
    async function serveMemorySearch() {
      if (!['desktop', 'local-user'].includes(actor)) fail(403, 'LOCAL_ONLY', '语义检索仅限本机。')
      const { workspacePath, query, version } = request.read('recall')
      if (!text(query) || query.length > 4000 || !Number.isSafeInteger(version))
        fail(400, 'INVALID_QUERY', '请输入检索内容和记忆版本。')
      await validateRoot(workspacePath)
      await open()
      const learning = required(store.experience, 'experience')
      const stamp = learning.stamp()
      if (required(stamp, 'stamp') < 0) return { status: 200, body: { status: 'paused', matches: [] } }
      const book = await memory(workspacePath, { action: 'list' })
      if (book.version !== version) return { status: 200, body: { status: 'stale', matches: [] } }
      if (!book.notes.length)
        return { status: 200, body: { status: 'ready', indexed: 0, reused: 0, matches: [] } }
      const result = await learning.vectors.search(workspacePath, book, query, async () => {
        const current = await memory(workspacePath, { action: 'list' })
        return !isClosed() && current.version === version && learning.stamp() === stamp
      })
      return { status: 200, body: result }
    }
    if (pathname === `${base}/memory/search` && method === 'POST') {
      return await serveMemorySearch()
    }
    async function serveMemory() {
      const input = request.read('memory')
      await validateRoot(input.workspacePath)
      const book = await memory(input.workspacePath, input)
      if (book.notes.length || input.action !== 'list') {
        await open()
        store.experience?.vectors.prune(input.workspacePath, book.notes)
      }
      if (book.notes.length && ['desktop', 'local-user'].includes(actor)) {
        const hints = store.experience?.recall(
          input.workspacePath,
          required(env, 'env').NEKO_SIMULATION === '1' ? 'simulation' : 'measured',
          book.notes
        )
        if (hints?.length) return { status: 200, body: { ...book, hints } }
      }
      return { status: 200, body: book }
    }
    if (pathname === `${base}/memory` && method === 'POST') {
      return await serveMemory()
    }
    async function contextRoute() {
      if (pathname === `${base}/context` && method === 'POST')
        return { status: 200, body: await explore(request.read('context'), options) }
      if (pathname === `${base}/experience` && ['GET', 'POST'].includes(method)) {
        await open()
        const learning = required(store.experience, 'experience')
        return {
          status: 200,
          body: method === 'GET' ? learning.report() : learning.change(request.read('changeExperience')),
        }
      }
    }
    const contextRouteResult = await contextRoute()
    if (contextRouteResult) return contextRouteResult

    return next(request)
  }
}
