import { useEffect, useRef, useState } from 'react'
import { core, type TerminalPacket } from '../services/core'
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
    function live(event: Event) {
      const data = (event as CustomEvent<TerminalPacket>).detail
      if (data.taskId === id && !timer)
        timer = window.setTimeout(() => {
          timer = 0
          pump.request()
        }, 550)
    }
    window.addEventListener('neko:terminal', live)
    window.addEventListener('neko:call-summary', live)
    pump.request()
    return () => {
      disposed = true
      window.clearTimeout(timer)
      window.removeEventListener('neko:terminal', live)
      window.removeEventListener('neko:call-summary', live)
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
  const running = [
    'planning',
    'queued',
    'running',
    'testing',
    'verifying',
    'reconnecting',
    'cancelling',
  ].includes(progress?.status ?? status)
  useEffect(() => {
    if (!visible || !online || (!running && !error)) return
    const timer = window.setInterval(() => queue.current?.request(), 4500)
    return () => window.clearInterval(timer)
  }, [online, visible, running, error])
  return { host, progress, error, retry: () => queue.current?.request() }
}
