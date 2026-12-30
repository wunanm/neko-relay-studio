import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { type Activity, type Channel, channels, type Room } from './api'
import { messageStreamStore } from './messageStreamStore'
import { callsInRoom, missingReceipts, recentCost } from './receiptCost'
import { useSending } from './sending'
import { watchRoom } from './stream'
export type Consultations = {
  id: string
  calls: number
  active: number
  missing: number
  cost: string
  open?: () => void
}

export function useRoom(
  channel: Channel,
  online: boolean,
  update: (channel: Channel) => void,
  report: (summary: Consultations) => void,
  open: () => void
) {
  const { id, revision } = channel
  const [feed] = useState(messageStreamStore)
  const snapshot = useSyncExternalStore(feed.subscribe, feed.read)
  const { room, live } = snapshot
  const [error, warn] = useState('')
  const [pending, wait] = useSending(id)
  const version = useRef(0)
  const connected = useRef(false)
  const accept = useCallback(
    (data: Room, metadata = true) => {
      ++version.current
      feed.accept(data)
      if (metadata) update(data.channel)
    },
    [update, feed]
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
      (paused) => {
        connected.current = false
        clearTimeout(reconnect)
        if (paused) {
          warn('实时同步连续失败，已暂停重试。请刷新或重新打开会话。')
          return
        }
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
  const postMessage = async (body: import('../../../packages/protocol/index.mts').RoomRequest) => {
    await channels.postMessage(id, body)
    if (!connected.current) await refresh()
  }
  const running = useMemo<Activity[]>(
    () => [
      ...live,
      ...pending
        .filter(
          (outgoing) =>
            outgoing.target &&
            !live.some((job) => job.key === outgoing.key || job.relay?.root === outgoing.key)
        )
        .map((outgoing) => ({ ...outgoing, target: outgoing.target ?? '', partial: '' })),
    ],
    [live, pending]
  )
  const active = running.length > 0
  const calls = callsInRoom(room, running),
    missing = missingReceipts(room, running)
  const loaded = !!room
  const cost = useMemo(() => recentCost(room?.receipts), [room?.receipts])
  const usage = useMemo(
    () => ({ id, calls, active: running.length, missing, cost, open }),
    [id, calls, running.length, missing, cost, open]
  )
  useEffect(() => {
    if (loaded) report(usage)
  }, [loaded, report, usage])
  async function stop(key: string) {
    try {
      await postMessage({ action: 'cancel', key })
    } catch (event) {
      warn((event as Error).message)
    }
  }

  return {
    postMessage,
    ...snapshot,
    replies: feed.streamingChunks,
    refresh,
    accept,
    stop,
    warn,
    error,
    pending,
    wait,
    running,
    calls,
    usage,
    active,
  }
}
