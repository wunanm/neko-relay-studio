type Delta = { messages?: { kind?: string; [field: string]: unknown }[]; [field: string]: unknown }
type Send = (cursor: string, data: Delta, encoded?: string) => void
type Frame = { cursor: string; data: Delta; encoded: string; bytes: number }
type Feed = {
  epoch: string
  index: number
  frames: Frame[]
  bytes: number
  listeners: Set<Send>
  timer?: NodeJS.Timeout
}

import { randomUUID } from 'node:crypto'
import { validChannelFrame } from '../../../packages/protocol/index.mts'
// Only authenticated local subscribers to one channel receive content. The
// shared workbench stream gets status metadata only.
export function channelStream() {
  const feeds = new Map<string, Feed>()
  function connect(id: string, last: string | null | undefined, snapshot: () => unknown, send: Send) {
    let feed = feeds.get(id)
    if (!feed) {
      feed = { epoch: randomUUID(), index: 0, frames: [], bytes: 0, listeners: new Set() }
      feeds.set(id, feed)
    }
    if (feed.listeners.size >= 8) throw Object.assign(Error('本群实时连接已达上限'), { status: 429 })
    clearTimeout(feed.timer)
    feed.timer = undefined
    const cursor = `${feed.epoch}.${feed.index}`
    const offset = feed.frames.findIndex((frame: { cursor: string }) => frame.cursor === last)
    if (last === cursor) send(cursor, { resumed: true })
    if (last !== cursor) {
      // A snapshot cursor (including .0) is not itself a buffered frame.
      // Resume only when the very next frame is still retained.
      const fromStart = feed.index === feed.frames.length && last === `${feed.epoch}.0`
      if (offset < 0 && !fromStart) send(cursor, { snapshot: snapshot() })
      else for (const frame of feed.frames.slice(offset + 1)) send(frame.cursor, frame.data, frame.encoded)
    }
    feed.listeners.add(send)
    return () => {
      feed.listeners.delete(send)
      if (!feed.listeners.size && !feed.timer) feed.timer = setTimeout(() => feeds.delete(id), 30000).unref()
    }
  }
  function publish(id: string, data: Delta, invalidate = false) {
    const feed = feeds.get(id)
    if (!feed) return
    // Do not replay pre-withdrawal content to reconnecting clients.
    if (invalidate || data.messages?.some((message) => message.kind === 'withdrawn')) {
      feed.frames = []
      feed.bytes = 0
    }
    const cursor = `${feed.epoch}.${++feed.index}`
    let encoded = JSON.stringify(data)
    if (Buffer.byteLength(encoded) > 1024 * 1024) {
      feed.frames = []
      feed.bytes = 0
      data = { invalidate: true }
      encoded = JSON.stringify(data)
    }
    const bytes = Buffer.byteLength(encoded)
    feed.frames.push({ cursor, data, bytes, encoded })
    feed.bytes += bytes
    while (feed.frames.length > 128 || feed.bytes > 1024 * 1024) feed.bytes -= feed.frames.shift()?.bytes ?? 0
    for (const send of [...feed.listeners]) {
      try {
        send(cursor, data, encoded)
      } catch {
        feed.listeners.delete(send)
      }
    }
    if (!feed.listeners.size && !feed.timer) feed.timer = setTimeout(() => feeds.delete(id), 30000).unref()
  }
  return {
    connect,
    publish,
    has: (id: string) => feeds.has(id),
    close() {
      for (const feed of feeds.values()) clearTimeout(feed.timer)
      feeds.clear()
    },
  }
}
const checkedFrames = new WeakSet()
export function subscribeChannel(
  response: import('node:http').ServerResponse,
  source: (last: string | undefined, send: Send) => () => void,
  last: string | string[] | undefined
) {
  let closed = false
  let pulse: NodeJS.Timeout | undefined
  let detach: (() => void) | undefined
  function cleanup() {
    if (closed) return
    closed = true
    clearInterval(pulse)
    detach?.()
  }
  function stop() {
    cleanup()
    if (!response.destroyed) response.destroy()
  }
  function safeWrite(text: string) {
    if (closed) return
    if (response.destroyed || response.writableEnded || response.writableLength > 512 * 1024) {
      stop()
      return
    }
    try {
      response.write(text)
    } catch {
      stop()
    }
  }
  const write = (cursor: string, data: Delta, encoded = JSON.stringify(data)) => {
    if (closed) return
    if (!checkedFrames.has(data)) {
      if (!validChannelFrame(data)) {
        stop()
        return
      }
      checkedFrames.add(data)
    }
    safeWrite(`id: ${cursor}\ndata: ${encoded}\n\n`)
  }
  const initial: (Omit<Frame, 'bytes' | 'encoded'> & { encoded?: string })[] = []
  let ready = false
  detach = source(typeof last === 'string' ? last : undefined, (cursor, data, encoded) => {
    if (ready) write(cursor, data, encoded)
    else initial.push({ cursor, data, encoded })
  })
  response.once('error', stop)
  response.once('close', cleanup)
  try {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    })
    safeWrite(': connected\n\n')
    ready = true
    for (const frame of initial) write(frame.cursor, frame.data, frame.encoded)
    if (!closed) pulse = setInterval(() => safeWrite(': keepalive\n\n'), 15000).unref()
  } catch {
    stop()
  }
}
