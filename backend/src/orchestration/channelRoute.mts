import type { RequestOf, RoomRequest } from '../../../packages/protocol/index.mts'
import type { ChatBody } from '../contracts.mjs'
import type { ChannelDirectory } from './drivers/channelMembers.mts'
import type { RouteServices } from './routes/services.mjs'

type ChannelContext = Pick<RouteServices['host'], 'cardsAllowed' | 'options' | 'env' | 'legacyTask'> &
  Pick<RouteServices['session'], 'get' | 'store' | 'open' | 'isClosed'> &
  Pick<RouteServices['team'], 'directoryForChat'> & {
    preparing: Map<string, { cancelled: boolean }>
    runtime: RouteServices['runtime']
    fail: typeof import('./taskDefinition.mts').fail
  }
type Read = import('./routes/services.mjs').RouteRequest['read']

function chatInput(input: RoomRequest): ChatBody {
  const { key, message, optionKey, regenerate, batch, attachments } = input
  if (!key || (!input.action && typeof message !== 'string'))
    throw Object.assign(Error('消息编号或正文无效。'), { status: 400, code: 'INVALID_CHANNEL' })
  return {
    ...input,
    key,
    message: message ?? '',
    optionKey: optionKey ?? undefined,
    regenerate: regenerate ?? undefined,
    batch: batch ?? undefined,
    attachments: attachments ?? undefined,
  }
}

import type { StoreHandle } from '../contracts.mjs'
import { channelFiles } from './channelFiles.mts'
import { detectRegistration } from './drivers/detectRegistration.mts'

function prepareSeat(ctx: ChannelContext, id: string, input: RequestOf<'standby'>) {
  const channel = ctx.store.channel(id)
  const seat = channel.members.find((member) => member.key === input?.optionKey)
  const route = seat && ctx.directoryForChat().routes.get(seat.key)
  if (
    !seat ||
    !route ||
    channel.revision !== input?.revision ||
    route.profile.memberId !== seat.id ||
    !route.option.ready ||
    ctx.isClosed() ||
    ctx.store.channelActivity(id).length
  )
    return false
  const scope = JSON.stringify([id, channel.revision, seat.key])
  return (
    route.agent.prepareAcp?.(scope) ??
    (channel.kind === 'direct' && channel.members.length === 1 && !!route.agent.prepareDirect?.(scope))
  )
}
export async function channelRoute(
  ctx: ChannelContext,
  method: string,
  pathname: string,
  read: Read,
  actor: string
) {
  const { store, open, options, legacyTask, directoryForChat, fail } = ctx
  if (!['desktop', 'local-user'].includes(actor)) fail(403, 'LOCAL_ONLY', '会话仅供本机使用。')
  const base = '/api/orchestration'
  if (method === 'POST' && pathname === `${base}/channels/detect`) {
    const input = read('detect')
    return { status: 200, body: await detectRegistration(input.id, ctx.env ?? process.env) }
  }
  const standby = pathname.match(/^\/api\/orchestration\/channels\/([\w-]+)\/standby$/)
  if (standby && method === 'POST') {
    await open()
    return { status: 200, body: { started: prepareSeat(ctx, standby[1], read('standby')) } }
  }
  const prefs = pathname.match(/^\/api\/orchestration\/channels\/([\w-]+)\/preferences$/)
  if (prefs) {
    if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '请求方法不支持')
    await open()
    return {
      status: 200,
      body: await store.preferences(prefs[1], read('channelPreferences', 'draft', 'saveDraft'), options),
    }
  }
  const files = pathname.match(/^\/api\/orchestration\/channels\/([\w-]+)\/files$/)
  if (files) {
    if (method !== 'POST') fail(405, 'METHOD_NOT_ALLOWED', '请求方法不支持')
    await open()
    return filesResponse(ctx, files[1], read('files', 'taskDirectory'))
  }
  const activity = pathname.match(/^\/api\/orchestration\/channels\/([\w-]+)\/activity$/)
  if (activity && method === 'GET') {
    await open()
    return { status: 200, body: { activity: store.channelActivity(activity[1]) } }
  }
  if (pathname === `${base}/recycle` && ['GET', 'POST'].includes(method)) {
    await open()
    const input = method === 'POST' ? read('changeRecycle') : undefined
    const archive =
      method === 'POST' &&
      input?.action !== 'conversation' &&
      input?.action !== 'channel' &&
      Array.isArray(input?.ids) &&
      input.ids.some((id: unknown) => typeof id === 'string' && !id.startsWith('core-'))
        ? await legacyTask?.()
        : undefined
    return {
      status: 200,
      body: { items: store.recycle(method === 'POST' ? (input ?? null) : undefined, archive) },
    }
  }
  if (pathname === `${base}/channels/running` && method === 'GET') {
    await open()
    return { status: 200, body: { relays: store.runningRelays() } }
  }
  if (pathname === `${base}/channels/local` && method === 'GET') {
    await open()
    return { status: 200, body: { channels: store.channels(), people: directoryForChat().people } }
  }
  if (pathname === `${base}/channels/search` && method === 'POST') {
    const input = read('channelSearch')
    if (typeof input?.query !== 'string' || !input.query.trim() || input.query.length > 128)
      fail(400, 'INVALID_QUERY', '请输入搜索内容')
    await open()
    return { status: 200, body: { hits: store.channelSearch(input.query.trim()) } }
  }
  return roomRequest(ctx, method, pathname, read)
}
async function filesResponse(
  { store, options, fail, get }: ChannelContext,
  id: string,
  input: RequestOf<'files'>
) {
  if (input?.taskDirectory === true) {
    const group = store.channel(id)
    const root = store.boundRoot(id)
    if (
      !root ||
      !input.binding ||
      !['group', 'direct'].includes(group.kind) ||
      group.preferences.project?.id !== input.binding ||
      input.taskId
    )
      fail(409, 'BINDING_CHANGED', '项目关联已变化，请重新选择。')
    return { status: 200, body: { workspacePath: root } }
  }
  return {
    status: 200,
    body: await channelFiles(store.channel(id), input, get, options, store.boundRoot(id)),
  }
}
async function roomRequest(ctx: ChannelContext, method: string, pathname: string, read: Read) {
  const { store, open, directoryForChat, fail, isClosed } = ctx
  const channels = pathname.match(/^\/api\/orchestration\/channels(?:\/([\w-]+)\/room)?$/)
  if (channels) {
    if (!['GET', 'POST'].includes(method)) fail(405, 'METHOD_NOT_ALLOWED', '请求方法不支持')
    const input = channels[1] && method === 'POST' ? chatInput(read('message', 'send')) : undefined
    await open()
    const { cards, library } = await prepareRequest(ctx, method, channels[1], input)
    if (isClosed()) fail(503, 'CLOSING', '服务正在关闭。')
    const directory = directoryForChat()
    if (channels[1]) {
      const data = await store.channelRoom(
        channels[1],
        method === 'POST' ? input : undefined,
        directory,
        cards,
        directoryForChat,
        ctx.options,
        library
      )
      if (method === 'POST' && input?.incremental === true) return { status: 200, body: { accepted: true } }
      return {
        status: 200,
        body: { ...data, channel: store.channel(channels[1]), receipts: store.channelReceipts(channels[1]) },
      }
    }
    if (method === 'POST')
      return { status: 200, body: { channel: store.changeChannel(read('saveChannel'), directory) } }
    return channelIndex(store, directory)
  }

  fail(404, 'CHANNEL_ROUTE', '未知会话请求')
}

async function prepareRequest(ctx: ChannelContext, method: string, id: string, input?: ChatBody) {
  const { preparing, runtime, cardsAllowed, fail } = ctx
  const send = method === 'POST' && id && input?.target
  const requestKey = JSON.stringify([id, input?.key])
  if (method === 'POST' && id && input?.action === 'cancel') {
    const waiting = preparing.get(requestKey)
    if (waiting) waiting.cancelled = true
  }
  const pending = send && input.action !== 'cancel' ? { cancelled: false } : null
  if (pending) {
    if (preparing.has(requestKey)) fail(409, 'DUPLICATE_REQUEST', '这条消息正在准备中。')
    preparing.set(requestKey, pending)
  }
  let cards: boolean, library: Awaited<ReturnType<StoreHandle['prepareLibrary']>> | undefined
  try {
    if (!id && method === 'GET') {
      await runtime.refresh()
    } else if (send && input.target) await runtime.refreshMember(input.target)
    cards = !!(send && input.cards === true && (await cardsAllowed?.()))
    if (id && input?.libraryIds !== undefined)
      library = await ctx.store.prepareLibrary(id, input, ctx.directoryForChat)
    if (pending?.cancelled) fail(409, 'CANCELLED', '已在调用前停止。')
  } finally {
    if (pending) preparing.delete(requestKey)
  }

  return { cards, library }
}
function channelIndex(store: StoreHandle, directory: ChannelDirectory) {
  const recent = store.lastConsultations()
  for (const { option: o } of directory.routes.values()) {
    const same = recent
      .filter(
        (r) =>
          r.agent === o.agentId &&
          r.model === o.modelId &&
          (r.effort ?? '') === o.effort &&
          (r.preset ?? undefined) === o.textPreset
      )
      .slice(0, 5)
    if (same.length) {
      const values = same.map((r) => Number(r.input) + Number(r.output))
      Object.assign(o, { recent: { min: Math.min(...values), max: Math.max(...values), n: values.length } })
    }
  }
  return {
    status: 200,
    body: { people: directory.people, guides: directory.guides, channels: store.channels() },
  }
}
