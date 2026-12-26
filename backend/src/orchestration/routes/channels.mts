import { channelRoute } from '../channelRoute.mjs'
import { fail } from '../taskDefinition.mjs'

export function channelRoutes(
  services: import('./services.mjs').RouteServices,
  next: import('./services.mjs').Dispatch
) {
  const {
    runtime,
    host: { env, legacyTask, cardsAllowed, options },
    session: { open, get, store, isClosed },
    team: { directoryForChat },
  } = services
  // Cancellation can arrive while a client is still probing, before room.request.
  const preparing = new Map()

  return async function dispatchChannels(request: import('./services.mjs').RouteRequest) {
    const { method, pathname, input, actor, base } = request

    if (pathname.startsWith(`${base}/channels`) || pathname === `${base}/recycle`)
      return channelRoute(
        {
          env,
          store,
          open,
          get,
          options,
          legacyTask,
          preparing,
          runtime,
          cardsAllowed,
          directoryForChat,
          fail,
          isClosed,
        },
        method,
        pathname,
        input as Parameters<typeof channelRoute>[3],
        actor
      )
    const room = pathname.match(/^\/api\/orchestration\/tasks\/(core-[\w-]+)\/room$/)
    async function applyRoom(id: string) {
      if (!['desktop', 'local-user'].includes(actor)) fail(403, 'LOCAL_ONLY', '工友群仅供本机使用。')
      if (method !== 'GET') fail(410, 'ROOM_ARCHIVED', '旧工友群已归档，请在消息中继续。')
      await open()
      return { status: 200, body: await store.room(get(id)) }
    }
    if (room) {
      return await applyRoom(room[1])
    }

    return next(request)
  }
}
