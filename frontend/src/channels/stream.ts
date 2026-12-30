import { validChannelFrame } from '../../../packages/protocol/index.mts'
import { relayApi } from '../services/api'
import type { Activity, Channel, Message, Receipt, Room } from './api'

type Frame = {
  invalidate?: boolean
  resumed?: boolean
  snapshot?: Room
  channel?: Channel
  activity: Activity[]
  messages?: Message[]
  receipts?: Receipt[]
  chunk?: { key: string; offset: number; text: string }
}
export function mergeFrame(room: Room | undefined, frame: Frame): Room {
  if (frame.snapshot) return frame.snapshot
  if (!room) throw Error('缺少会话快照')
  if (frame.resumed) return room
  const activity = frame.activity.map((job) => {
    const previous = room.activity?.find((item) => item.key === job.key)
    const partial = previous?.partial ?? ''
    if (job.key !== frame.chunk?.key) return { ...job, partial }
    const { offset, text } = frame.chunk
    if (offset > partial.length) throw Error('回复片段不连续')
    return { ...job, partial: partial.slice(0, offset) + text }
  })
  let messages = room.messages
  let receipts = room.receipts
  if (frame.messages?.length) {
    const incoming = new Map(frame.messages.map((item) => [item.id, item]))
    messages = messages
      .map((item) => {
        const newer = incoming.get(item.id)
        incoming.delete(item.id)
        return newer ?? item
      })
      .concat([...incoming.values()])
  }
  if (frame.receipts?.length) {
    const incoming = new Set(frame.receipts.map((item) => item.messageId))
    receipts = [...frame.receipts, ...receipts.filter((item) => !incoming.has(item.messageId))].slice(0, 100)
  }
  return {
    ...room,
    channel: frame.channel ?? room.channel,
    activity,
    active: activity[0]?.key,
    messages,
    receipts,
  }
}
export function watchRoom(
  id: string,
  receive: (room: Room, metadata: boolean) => void,
  disconnected: (paused?: boolean) => void
) {
  let source: EventSource
  let current: Room | undefined
  let retry: number | undefined
  let painting: number | undefined
  let disposed = false
  let failures = 0
  function cancelPaint() {
    if (painting !== undefined) cancelAnimationFrame(painting)
    painting = undefined
  }
  function resync(stream: EventSource) {
    if (disposed || stream !== source) return
    cancelPaint()
    stream.onerror = null
    stream.onmessage = null
    stream.close()
    current = undefined
    clearTimeout(retry)
    const paused = ++failures >= 5
    disconnected(paused)
    if (!paused)
      retry = window.setTimeout(
        connect,
        Math.min(30000, 1000 * 2 ** (failures - 1)) + Math.floor(Math.random() * 500)
      )
  }
  function connect() {
    if (disposed) return
    const stream = new EventSource(
      `${relayApi.apiBase}/api/orchestration/channels/${encodeURIComponent(id)}/events`
    )
    source = stream
    stream.onerror = () => resync(stream)
    stream.onmessage = (event) => {
      if (disposed || source !== stream) return
      try {
        const frame: Frame = JSON.parse(event.data)
        if (!validChannelFrame(frame)) throw Error('群消息数据异常，正在重新同步。')
        if (frame.invalidate) {
          resync(stream)
          return
        }
        current = mergeFrame(current, frame)
        // Merge every delta synchronously for offset validation. Render bursty
        // model output at most once per paint, but never delay a final receipt.
        if (frame.chunk && !frame.snapshot && !frame.channel && !frame.messages && !frame.receipts) {
          painting ??= requestAnimationFrame(() => {
            painting = undefined
            if (!disposed && current) receive(current, false)
          })
        } else {
          cancelPaint()
          receive(current, !!(frame.snapshot || frame.channel))
        }
        failures = 0
      } catch {
        resync(stream)
      }
    }
  }
  connect()
  return () => {
    disposed = true
    cancelPaint()
    clearTimeout(retry)
    source.close()
  }
}
