import { createReplyBuffer, sameProgress } from './replyBuffer'
import { watchRoom } from './stream'
import { useCallback, useEffect, useState, useRef, useMemo } from 'react'
import { channels, type Channel, type Room, type Activity } from './api'
import { useSending } from './sending'
import { callsInRoom, missingReceipts, recentCost } from './receiptCost'
export type Consultations = { id: string; calls: number; active: number; missing: number; cost: string }

export function useRoom(
  channel: Channel,
  online: boolean,
  update: (channel: Channel) => void,
  report: (summary: Consultations) => void
) {
  const { id, revision } = channel
  const [room, set] = useState<Room>()
  const [error, warn] = useState('')
  const [pending, wait] = useSending(id)
  const [live, stream] = useState<Activity[]>([])
  const [replies] = useState(createReplyBuffer)
  const current = useRef<Room>()
  const version = useRef(0)
  const connected = useRef(false)
  const accept = useCallback(
    (data: Room, metadata = true) => {
      ++version.current
      const previous = current.current
      current.current = data
      replies.update(data.activity ?? [])
      if (
        !metadata &&
        previous &&
        previous.messages === data.messages &&
        previous.receipts === data.receipts &&
        previous.channel === data.channel &&
        sameProgress(previous.activity, data.activity)
      )
        return
      set(data)
      stream(data.activity ?? [])
      if (metadata) update(data.channel)
    },
    [update, replies]
  )
  const refresh = useCallback(async () => {
    const tick = ++version.current
    try {
      const data = await channels.room(id)
      if (tick === version.current) accept(data)
    } catch (error) {
      if (tick === version.current) warn((error as Error).message)
    }
  }, [accept, id])
  useEffect(() => {
    if (!online || revision < 1) return
    let reconnect: number | undefined
    const cancel = watchRoom(
      id,
      (data, metadata) => {
        connected.current = true
        clearTimeout(reconnect)
        accept(data, metadata)
      },
      () => {
        connected.current = false
        clearTimeout(reconnect)
        reconnect = window.setTimeout(() => void refresh(), 1000)
      }
    )
    return () => {
      connected.current = false
      clearTimeout(reconnect)
      cancel()
      version.current++
    }
  }, [id, online, revision, accept, refresh])
  const postMessage = async (body: object) => {
    await channels.postMessage(id, body)
    if (!connected.current) await refresh()
  }
  const running: Activity[] = [
    ...live,
    ...pending
      .filter(
        (outgoing) =>
          outgoing.target && !live.some((job) => job.key === outgoing.key || job.relay?.root === outgoing.key)
      )
      .map((outgoing) => ({ ...outgoing, target: outgoing.target ?? '', partial: '' })),
  ]
  const active = running.length > 0
  const calls = callsInRoom(room, running),
    missing = missingReceipts(room, running)
  const loaded = !!room
  const cost = useMemo(() => recentCost(room?.receipts), [room?.receipts])
  useEffect(() => {
    if (loaded) report({ id, calls, active: running.length, missing, cost })
  }, [id, loaded, calls, missing, running.length, report, cost])
  async function stop(key: string) {
    try {
      await postMessage({ action: 'cancel', key })
    } catch (event) {
      warn((event as Error).message)
    }
  }

  return {
    postMessage,
    replies,
    room,
    refresh,
    accept,
    stop,
    warn,
    error,
    pending,
    wait,
    running,
    calls,
    active,
    live,
  }
}
