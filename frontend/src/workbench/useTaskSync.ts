import { core, type Summary } from '../services/core'
import { useCallback, useEffect, useState } from 'react'
import { type BackendHealth, DEFAULT_MODEL_CATALOG, type ModelCatalog, type RelayTask } from '../types/relay'
import { relayApi } from '../services/api'

import React from 'react'

export function useTaskSync() {
  const [worker, setWorker] = useState(false)
  const [health, setHealth] = useState<BackendHealth | null>(null)
  const [catalog, setCatalog] = useState<ModelCatalog>(DEFAULT_MODEL_CATALOG)
  const [tasks, setTasks] = useState<RelayTask[]>([])
  const [textTasks, setTextTasks] = useState<Summary[]>([])
  const [checking, setChecking] = useState(true)
  const backendOnline = Boolean(health?.ok)
  const [stream, setStream] = useState({ ready: false, epoch: 0 })
  const seenBackend = React.useRef(false)
  const bridge = health?.bridges.neko
  const configured = Boolean(bridge?.configured ?? bridge?.connected)
  const isDesktopApp = Boolean(typeof window !== 'undefined' && window.desktopAPI?.isDesktop)
  const refreshing = React.useRef(false)

  const historyVersion = React.useRef(0)
  const knownTextTasks = React.useRef(new Set<string>())
  const refreshTextTasks = useCallback(async () => {
    const version = ++historyVersion.current
    try {
      const list = await core.history()
      if (version !== historyVersion.current) return
      knownTextTasks.current = new Set(list.tasks.map((t) => t.id))
      setTextTasks((prev) => {
        const prior = new Map(prev.map((t) => [t.id, t]))
        return list.tasks.map((t) => {
          const existing = prior.get(t.id)
          return existing && existing.updatedAt > t.updatedAt ? existing : t
        })
      })
    } catch {
      // Older backends can still run project tasks.
    }
  }, [])

  const syncTextTask = useCallback(
    (
      id: string,
      status: string,
      updatedAt: string,
      members?: Pick<Summary, 'author' | 'reviewer' | 'teamIds'>
    ) => {
      if (!knownTextTasks.current.has(id) || status === 'awaiting_approval') {
        void refreshTextTasks()
        return
      }
      setTextTasks((prev) =>
        prev.map((t) =>
          t.id === id && t.updatedAt < updatedAt ? { ...t, ...members, status, updatedAt } : t
        )
      )
    },
    [refreshTextTasks]
  )

  const refreshAll = useCallback(async () => {
    if (refreshing.current) return
    refreshing.current = true
    setChecking(true)
    try {
      const h = await relayApi.checkHealth()
      const online = Boolean(h?.ok)
      if (online) {
        seenBackend.current = true
        setWorker(!!h?.worker)
      }
      if (!online && (isDesktopApp || seenBackend.current)) {
        setStream((old) => ({ ...old, ready: false }))
        setHealth(null)
        return
      }
      const [list, models] = await Promise.all([
        relayApi.listTasks(online),
        relayApi.getModelCatalog(online),
        online && refreshTextTasks(),
      ])
      setHealth(h)
      setCatalog(models)
      setTasks(list)
    } catch {
      setHealth(null)
    } finally {
      refreshing.current = false
      setChecking(false)
    }
  }, [isDesktopApp, refreshTextTasks])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  useEffect(() => {
    if (!backendOnline) {
      if (!isDesktopApp && !seenBackend.current) return
      const recover = () => void refreshAll()
      const retry = window.setInterval(recover, 5000)
      window.addEventListener('online', recover)
      return () => {
        window.clearInterval(retry)
        window.removeEventListener('online', recover)
      }
    }
    let disposed = false
    const timer = window.setInterval(async () => {
      const next = await relayApi.checkHealth()
      if (!disposed && next?.ok) setHealth(next)
      if (!disposed && !next?.ok) void refreshAll()
    }, 15000)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [backendOnline, isDesktopApp, refreshAll])
  useEffect(() => {
    if (!backendOnline) return
    return relayApi.subscribeEvents(syncTextTask, refreshTextTasks, (ready) =>
      setStream((old) => ({ ready, epoch: old.epoch + Number(ready) }))
    )
  }, [backendOnline, syncTextTask, refreshTextTasks])
  function registerCreatedTask(created: Summary) {
    ++historyVersion.current
    knownTextTasks.current.add(created.id)
    setTextTasks((prev) => [created, ...prev.filter((t) => t.id !== created.id)])
  }
  return {
    worker,
    health,
    catalog,
    tasks,
    textTasks,
    checking,
    backendOnline,
    stream,
    seenBackend,
    bridge,
    configured,
    isDesktopApp,
    refreshTextTasks,
    syncTextTask,
    refreshAll,
    registerCreatedTask,
  }
}
