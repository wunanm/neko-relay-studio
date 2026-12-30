import { phoneFrame } from '../../../packages/protocol/index.mts'
import type { StoreHandle } from '../contracts.mjs'
import type { ApprovedDevice } from './remoteGate.mts'
import type { Activity } from './roomTypes.mjs'

type MobileMessage = {
  id: string
  kind: string
  sender: string
  at: string
  target?: string
  quote?: string
  thread?: string
  text: string
  relay?: {
    root: string
    kind: string
    question?: object
    author?: string
    reviewer?: string
    limit?: number
    calls?: number
    mode?: string
    continuation?: string
  }
  delivery?: { id: string; title: string; files?: string[] | number }
  collapsed?: boolean | number
  unconfirmed?: boolean
  batch?: string
  profile?: { roundtableStage?: string }
}
type Frame = {
  snapshot?: Frame
  resumed?: boolean
  messages?: MobileMessage[]
  activity?: Activity[]
  chunk?: object
}

import { createHash } from 'node:crypto'
import { errorInfo } from '../errorInfo.mts'
import { deny } from './remoteGate.mts'

// Whitelist the public conversation. In particular, don't pass on the
// desktop envelope (task roster, project settings, model profile, receipts).
function visibleMessage(device: { ids: string[] }, raw: MobileMessage, transferable: boolean) {
  const { id, sender, kind, at, target, quote, thread, text, relay, delivery, collapsed, unconfirmed } = raw
  const shared = delivery && device.ids.includes(delivery.id)
  const key =
    delivery && !shared ? `delivery-${createHash('sha256').update(id).digest('hex').slice(0, 24)}` : id
  if (collapsed) return { id: key, at, kind, collapsed: true, text: '' }
  const message = {
    id: key,
    sender,
    kind,
    at,
    target: target ?? undefined,
    quote: quote ?? undefined,
    thread: thread ?? undefined,
    text,
    unconfirmed,
    ...(transferable && { transferable: true }),
    ...(raw.batch && { batch: true }),
    ...(raw.profile?.roundtableStage && { roundtable: true }),
    ...(delivery && {
      delivery: {
        id: shared ? delivery.id : undefined,
        title: delivery.title,
        files: Array.isArray(delivery.files) ? delivery.files.length : delivery.files,
      },
    }),
  }
  if (relay) {
    const { root, kind, question, author, reviewer, limit, calls, mode, continuation } = relay
    return { ...message, relay: { root, kind, question, author, reviewer, limit, calls, mode, continuation } }
  }
  return message
}

function projectFrame(device: ApprovedDevice, channelId: string, frame: Frame): object {
  if (frame.snapshot) return { snapshot: projectFrame(device, channelId, frame.snapshot) }
  if (frame.resumed) return { resumed: true }
  const offers =
    frame.messages?.length && device.rights.chat
      ? device.handoffs?.project(channelId, frame.messages)
      : undefined
  const messages = frame.messages?.map((message) =>
    visibleMessage(device, message, !!offers?.has(message.id))
  )
  const activity = frame.activity?.map((job) => {
    const { key, target, partial, phase, started, seq, relay } = job
    const canCancel = device.jobs.get(relay?.root ?? key) === channelId
    return { key, target, partial, phase, started, seq, relay, canCancel }
  })
  return { messages, activity, chunk: frame.chunk }
}

// A fetch stream keeps the proof in a header, never in a URL or an event id.
// Only the selected conversation occupies a channelStream subscription.
export function phoneEvents(
  store: Pick<StoreHandle, 'channelFeed'>,
  device: ApprovedDevice,
  input: { channelId?: string },
  check: () => void,
  last: string | string[] | undefined,
  res: import('node:http').ServerResponse,
  headers: import('node:http').OutgoingHttpHeaders
) {
  const { channelId } = input
  if (channelId != null && !device.channels.includes(channelId)) deny(403, '会话未共享')
  if (device.streams.size >= 2) deny(429, '实时连接已满，请关闭其他页面')
  let detach: (() => void) | undefined,
    timer: ReturnType<typeof setInterval> | undefined,
    closed = false
  function close() {
    if (closed) return
    closed = true
    clearInterval(timer)
    device.streams.delete(subscription)
    detach?.()
    res.destroy()
  }
  function write(s: string) {
    if (closed) return
    try {
      check()
      if (res.destroyed || res.writableEnded || res.writableLength > 512 * 1024) return close()
      res.write(s)
    } catch {
      close()
    }
  }
  const subscription = { close, sync: () => write('event: sync\ndata: {}\n\n') }
  const initial: string[] = []
  function receive(cursor: string, frame: object) {
    if (!channelId) return
    const encoded = `id: ${cursor}\ndata: ${JSON.stringify(phoneFrame.parse(projectFrame(device, channelId, frame)))}\n\n`
    if (res.headersSent) write(encoded)
    else initial.push(encoded)
  }
  if (channelId) {
    try {
      detach = store.channelFeed(channelId)(typeof last === 'string' ? last : undefined, receive)
    } catch (error) {
      if (errorInfo(error).status === 429) deny(429, '该会话订阅已满')
      deny(409, '会话已变化，请在电脑上重新核对')
    }
  }
  res.once('close', close)
  device.streams.add(subscription)
  timer = setInterval(() => write(': keepalive\n\n'), 9000).unref()
  res.writeHead(200, {
    ...headers,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  })
  for (const event of initial) write(event)
  subscription.sync()
}
