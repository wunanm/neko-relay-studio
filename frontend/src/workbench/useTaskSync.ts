import { core, type Summary } from '../services/core'
import { useCallback, useEffect, useState } from 'react'
import { type BackendHealth, DEFAULT_MODEL_CATALOG, type ModelCatalog, type RelayTask } from '../types/relay'
import { relayApi } from '../services/api'

import React from 'react'

export function useTaskSync(includeArchive = true) {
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
  const refreshing = React.useRef(0)

  const historyVersion = React.useRef(0)
  const knownTextTasks = React.useRef(new Set<string>())
  // The history index omits the plan. Retain only a revision from the same
  // snapshot, including when its notification beats the create response.
  const revisions = React.useRef(new Map<string, { updatedAt: string; planVersion: number }>())
  const refreshTextTasks = useCallback(async () => {
    const version = ++historyVersion.current
    try {
      const list = await core.history()
      if (version !== historyVersion.current) return
      knownTextTasks.current = new Set(list.tasks.map((t) => t.id))
      for (const id of revisions.current.keys())
        if (!knownTextTasks.current.has(id)) revisions.current.delete(id)
      const snapshot = new Map(revisions.current)
      setTextTasks((prev) => {
        const prior = new Map(prev.map((t) => [t.id, t]))
        return list.tasks.map((t) => {
          const existing = prior.get(t.id)
          if (existing && existing.updatedAt > t.updatedAt) return existing
          const revision = snapshot.get(t.id)
          const planVersion =
            revision?.updatedAt === t.updatedAt
              ? revision.planVersion
              : existing?.updatedAt === t.updatedAt
                ? existing.planVersion
                : undefined
          return planVersion == null ? t : { ...t, planVersion }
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
      update?: Pick<Summary, 'author' | 'reviewer' | 'teamIds' | 'planVersion'>
    ) => {
      const prior = revisions.current.get(id)
      if (update?.planVersion != null && (!prior || prior.updatedAt <= updatedAt))
        revisions.current.set(id, { updatedAt, planVersion: update.planVersion })
      if (!knownTextTasks.current.has(id) || status === 'awaiting_approval') void refreshTextTasks()
      setTextTasks((prev) =>
        prev.map((t) =>
          t.id === id &&
          (t.updatedAt < updatedAt ||
            (t.updatedAt === updatedAt && t.planVersion == null && update?.planVersion != null))
            ? { ...t, ...update, status, updatedAt }
            : t
        )
      )
    },
    [refreshTextTasks]
  )

  const refreshAll = useCallback(async () => {
    const generation = ++refreshing.current
    setChecking(true)
    try {
      const h = await relayApi.checkHealth()
      if (generation !== refreshing.current) return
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
        includeArchive || !online || h?.worker ? relayApi.listTasks(online) : undefined,
        relayApi.getModelCatalog(online),
        online && refreshTextTasks(),
      ])
      if (generation !== refreshing.current) return
      setHealth(h)
      setCatalog(models)
      if (list) setTasks(list)
    } catch {
      if (generation === refreshing.current) setHealth(null)
    } finally {
      if (generation === refreshing.current) setChecking(false)
    }
  }, [isDesktopApp, refreshTextTasks, includeArchive])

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
      // Successful heartbeats often carry the identical small JSON document.
      // Keep its identity so an idle check cannot repaint a streaming conversation.
      if (!disposed && next?.ok)
        setHealth((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next))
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
    setTextTasks((prev) => {
      const existing = prev.find((t) => t.id === created.id)
      return existing && existing.updatedAt > created.updatedAt
        ? prev
        : [created, ...prev.filter((t) => t.id !== created.id)]
    })
    if ((revisions.current.get(created.id)?.updatedAt ?? '') > created.updatedAt) void refreshTextTasks()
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
