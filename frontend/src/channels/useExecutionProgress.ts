import { useEffect, useRef, useState } from 'react'
import { appEvents } from '../services/appEvents'
import { core } from '../services/core'
import { snapshotPump } from '../services/observation'
import type { Job } from './api'
import type { Progress } from './executionGraph'

export function useExecutionProgress({ id, status, updatedAt }: Job, online: boolean) {
  const host = useRef<HTMLElement>(null)
  const [visible, show] = useState(false)
  const [progress, set] = useState<Progress>()
  const [error, warn] = useState('')
  const queue = useRef<ReturnType<typeof snapshotPump>>()
  useEffect(() => {
    if (!host.current) return
    const observer = new IntersectionObserver(([entry]) => show(entry.isIntersecting), {
      rootMargin: '200px',
    })
    observer.observe(host.current)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!visible || !online) return
    let disposed = false
    const pump = snapshotPump(async () => {
      try {
        const next = await core.progress(id)
        if (disposed || next.id !== id) return
        set((last) => (last?.updatedAt === next.updatedAt && last.status === next.status ? last : next))
        warn('')
      } catch (e) {
        if (!disposed) warn((e as Error).message)
      }
    })
    queue.current = pump
    let timer = 0
    function live(data: { taskId: string }) {
      if (data.taskId === id && !timer)
        timer = window.setTimeout(() => {
          timer = 0
          pump.request()
        }, 550)
    }
    const unsubscribe = [
      appEvents.terminal.subscribe(live),
      appEvents.summary.subscribe(live),
      appEvents.snapshot.subscribe(live),
      appEvents.restored.subscribe(() => pump.request()),
    ]
    pump.request()
    return () => {
      disposed = true
      window.clearTimeout(timer)
      for (const stop of unsubscribe) stop()
      pump.stop()
      queue.current = undefined
    }
  }, [id, visible, online])
  const last = updatedAt ?? status
  const seen = useRef(last)
  useEffect(() => {
    if (seen.current === last) return
    seen.current = last
    queue.current?.request()
  }, [last])
  // The shared SSE stream refreshes on snapshots and reconnects. Retry a
  // failed fetch only, with a bounded backoff while the card is in view.
  const [failures, fail] = useState(0)
  useEffect(() => {
    if (!visible || !online || !error || failures >= 3) return
    const timeout = window.setTimeout(
      () => {
        fail((n) => n + 1)
        queue.current?.request()
      },
      1000 * 2 ** failures
    )
    return () => window.clearTimeout(timeout)
  }, [visible, online, error, failures])
  useEffect(() => {
    if (!error) fail(0)
  }, [error])
  return { host, progress, error, retry: () => queue.current?.request() }
}
