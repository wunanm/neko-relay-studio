import { useOnChange } from '../../useOnChange'
import { ensureValue } from '../../viewValues'
import { collect, laneKey, recent, snapshotPump, type Lanes } from '../../services/observation'
import type { TerminalPacket } from '../../services/core'
import { useCallback, useMemo, useEffect, useRef, useState } from 'react'
import { core, registerNames, taskSummary, type Entry, type Task } from '../../services/core'

import type { CoreView, DeskProps } from './types'
export const note = (e: unknown) => (e instanceof Error ? e.message : '请求失败')
export function useTaskSnapshot({ id, online, stream, updatedAt, onSync }: DeskProps) {
  const [source, setTask] = useState<Task>()
  const [feed, setFeed] = useState<Lanes>(new Map())
  useEffect(() => {
    let queue: Lanes = new Map(),
      timer = 0
    function receive(e: Event) {
      const p = (e as CustomEvent<TerminalPacket>).detail
      if (p?.taskId !== id || !p.row?.seq) return
      queue = collect(queue, [p])
      if (!timer)
        timer = window.setTimeout(() => {
          const batch = queue
          queue = new Map()
          timer = 0
          setFeed((previous) => {
            const merged = new Map(previous)
            for (const [key, rows] of batch) {
              const next = recent([...(merged.get(key) ?? []), ...rows])
              merged.delete(key)
              merged.set(key, next)
            }
            while (merged.size > 32)
              merged.delete(ensureValue(merged.keys().next().value, 'merged.keys(.next().valu'))
            return merged
          })
        }, 64)
    }
    window.addEventListener('neko:terminal', receive)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('neko:terminal', receive)
    }
  }, [id])
  const current = useMemo(() => {
    if (!source || !feed.size) return source
    const s = source.orchestration
    const invocations = s.invocations.map((c) => {
      if (c.status !== 'running') return c
      const entries = feed.get(laneKey(c.id, c.agentId, c.nodeId, c.native?.id))
      return entries ? { ...c, terminal: recent([...(c.terminal ?? []), ...entries]) } : c
    })
    return { ...source, orchestration: { ...s, invocations } }
  }, [source, feed])
  const [ledger, setLedger] = useState<Entry[]>([])
  const [revision, reload] = useState(0)
  const refresh = () => reload((v) => v + 1)
  const state = current?.orchestration
  const status = state?.status ?? ''
  const pending = [
    'planning',
    'queued',
    'running',
    'testing',
    'verifying',
    'cancelling',
    'reconnecting',
  ].includes(status)
  const [synced, setSynced] = useState(-1)
  const [readError, setReadError] = useState('')
  const resolveObservation = () =>
    !online || !stream.ready ? 'retry' : readError ? 'stale' : synced !== stream.epoch ? 'sync' : 'live'
  const observation: CoreView['observation'] = resolveObservation()
  const latest = useRef({ stream, updatedAt })
  latest.current = { stream, updatedAt }
  const pump = useRef<ReturnType<typeof snapshotPump>>()
  useEffect(() => {
    if (!online) return
    let disposed = false
    const queue = snapshotPump(async () => {
      const { stream: link, updatedAt: known } = latest.current
      try {
        const [r, l] = await Promise.all([core.task(id), core.ledger(id)])
        if (disposed || r.task.id !== id || latest.current.stream.epoch !== link.epoch) return
        registerNames(r.task.orchestration.invocations)
        setTask((prev) => (prev && prev.updatedAt > r.task.updatedAt ? prev : r.task))
        setLedger(l.ledger)
        setReadError('')
        if (link.ready && latest.current.stream.ready) setSynced(link.epoch)
        if (r.task.updatedAt > known) {
          const { author, reviewer, teamIds, planVersion } = taskSummary(r.task)
          onSync(id, r.task.orchestration.status, r.task.updatedAt, {
            author,
            reviewer,
            teamIds,
            planVersion,
          })
        }
      } catch (e) {
        if (!disposed && latest.current.stream.epoch === link.epoch) setReadError(note(e))
      }
    })
    pump.current = queue
    return () => {
      disposed = true
      queue.stop()
      pump.current = undefined
    }
  }, [id, online, onSync])
  useOnChange(
    [id, online, updatedAt, revision, onSync, stream.epoch],
    useCallback(() => {
      pump.current?.request()
    }, [])
  )
  useEffect(() => {
    if (!online || (!pending && !readError && stream.ready)) return
    const timer = window.setInterval(() => pump.current?.request(), 5000)
    return () => window.clearInterval(timer)
  }, [online, pending, readError, stream.ready])
  return { current, setTask, ledger, refresh, state, status, pending, observation, readError, pump }
}
