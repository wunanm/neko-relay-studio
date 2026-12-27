import { catSeat } from '../drivers/antigravity/models.mts'
import { fail, text } from '../taskDefinition.mts'
import { transition } from '../workflow.mts'

export function systemRoutes(
  services: import('./services.mjs').RouteServices,
  next: import('./services.mjs').Dispatch
) {
  const {
    session: { open, get, pending, store, writing, update, notices },
    team: { engine },
    runtime: { agents },
  } = services
  return async function dispatchSystem(request: import('./services.mjs').RouteRequest) {
    const { method, pathname, input, actor, base } = request

    if (pathname === `${base}/preferences` && ['GET', 'POST'].includes(method)) {
      if (!['desktop', 'local-user'].includes(actor)) fail(403, 'LOCAL_ONLY', '桌面偏好仅限本机')
      if (method === 'POST' && !input) fail(400, 'INVALID_PREFERENCES', '请提供偏好设置')
      await open()
      return {
        status: 200,
        body: store.uiPreferences(method === 'POST' ? request.read('savePreferences') : undefined),
      }
    }
    if (pathname === `${base}/ui-record` && method === 'POST') {
      if (!['desktop', 'local-user'].includes(actor)) fail(403, 'LOCAL_ONLY', '仅限本机')
      await open()
      return { status: 200, body: store.uiRecord(request.read('uiRead', 'uiWrite')) }
    }
    async function serveSearch() {
      const input = request.read('search')
      if (!['desktop', 'local-user'].includes(actor)) fail(403, 'LOCAL_ONLY', '正文搜索仅供本机使用')
      if (!text(input?.query) || input.query.length > 256) fail(400, 'INVALID_QUERY', '请输入 1 到 256 字')
      await open()
      const matches = store.searchText(input.query.trim().toLowerCase())
      return { status: 200, body: { ids: matches.map((m) => m.id), matches } }
    }
    if (pathname === `${base}/search` && method === 'POST') {
      return await serveSearch()
    }
    async function notificationsRoute() {
      if (pathname === `${base}/notifications` && method === 'GET') {
        if (!['desktop', 'local-user'].includes(actor)) fail(403, 'LOCAL_ONLY', '通知记录仅供本机查看。')
        await open()
        return { status: 200, body: notices.status() }
      }
    }
    const notificationsRouteResult = await notificationsRoute()
    if (notificationsRouteResult) return notificationsRouteResult

    async function serveBudgets() {
      if (!['desktop', 'local-user'].includes(actor)) fail(403, 'LOCAL_ONLY', '每日预算仅限本机设置。')
      await open()
      return {
        status: 200,
        body: store.budgets(
          method === 'POST' ? request.read('saveBudgets') : null,
          agents.map((a) => catSeat(a.agentId))
        ),
      }
    }
    if (pathname === `${base}/budgets` && ['GET', 'POST'].includes(method)) {
      return await serveBudgets()
    }
    async function serveStopAll() {
      if (!['desktop', 'local-user'].includes(actor) || input?.confirmed !== true)
        fail(403, 'LOCAL_ONLY', '请在本机确认停止全部任务。')
      await open()
      // No await between snapshot and cancellation. The event loop cannot schedule another wave here.
      store.stopRoom?.()
      const stopped = [],
        pendingWrites = []
      for (const { id, status } of store.list()) {
        if (['completed', 'failed', 'cancelled', 'rejected', 'needs_revision'].includes(status)) continue
        if (writing.has(id) || pending.has(id)) {
          pendingWrites.push(id)
          continue
        }
        const task =
          status === 'cancelling'
            ? get(id)
            : update(id, 'cancelAll', ({ orchestration }, now) =>
                transition(orchestration, { type: 'cancel', reason: '停止全部' }, { actor, now })
              )
        if (task) {
          engine.dispatch(task)
          stopped.push({
            id,
            status: task.orchestration.status,
            unresolved: task.orchestration.cancellation?.unresolvedInvocationIds,
          })
        }
      }
      return { status: 200, body: { stopped, pendingWrites } }
    }
    if (pathname === `${base}/stop-all` && method === 'POST') {
      return await serveStopAll()
    }

    return next(request)
  }
}
