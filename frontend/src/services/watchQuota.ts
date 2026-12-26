import { useCommittedCallback } from './useCommittedCallback'
import { relayApi } from './api'

const names = { codex: 'Codex', neko: '猫猫', money: '百炼', history: '用量' }
type Key = keyof typeof names
type Mode = 'poll' | 'event' | 'manual'
type Report = Awaited<ReturnType<typeof relayApi.limits>>
type View = {
  merge: (v: Report) => void
  busy: (v: boolean) => void
  fail: (v: string) => void
  scan: () => void
}

export function watchQuota(id: string, view: View) {
  const keys = Object.keys(names) as Key[]
  const delay = { codex: 20000, neko: 5000, money: 120000, history: 60000 }
  const due = { codex: 0, neko: 0, money: 0, history: 0 }
  const running = new Set<Key>()
  const queued = new Map<Key, Mode>()
  const failures = new Set<Key>()
  const pending = new Set<Key>()
  let disposed = false
  let last = 0,
    timer = 0
  function schedule() {
    window.clearTimeout(timer)
    if (disposed || document.hidden) return
    const available = keys.filter((key) => !running.has(key))
    if (!available.length) return
    const next = Math.min(...available.map((key) => due[key]))
    timer = window.setTimeout(() => refresh('poll'), Math.max(0, next - Date.now()))
  }

  async function read(key: Key, mode: Mode) {
    const applyRunning = () => {
      // Preserve one trailing read when a reply arrives during a stale query.
      if (mode !== 'poll' && queued.get(key) !== 'manual') queued.set(key, mode)
      return
    }
    if (running.has(key)) {
      return applyRunning()
    }
    running.add(key)
    try {
      const part = await relayApi.limits(id, key, mode === 'manual')
      if (disposed) return
      if (key === 'neko') delay.neko = part.nekoSource === 'agy CLI' ? 60000 : 5000
      if (key === 'codex' && !part.windows?.length) throw Error()
      if (key === 'neko' && !part.neko?.includes('%')) throw Error()
      if (key === 'money' && part.money?.coupons == null && !part.money?.bill) throw Error()
      failures.delete(key)
      view.merge(part)
    } catch {
      if (!disposed) failures.add(key)
    } finally {
      running.delete(key)
      const applyDisposed = () => {
        due[key] = Date.now() + (failures.has(key) ? 30000 : delay[key])
        view.fail(
          failures.size ? `${[...failures].map((k) => names[k]).join('、')} 未同步，已有数据可能过期` : ''
        )
        const next = queued.get(key)
        queued.delete(key)
        if (next) void read(key, next)
        else if (pending.delete(key) && !pending.size) view.busy(false)
        schedule()
      }
      if (!disposed) {
        applyDisposed()
      }
    }
  }

  function refresh(mode: Mode) {
    const now = Date.now()
    if (mode === 'manual') {
      view.busy(true)
      view.scan()
    }
    for (const key of keys) {
      if (mode === 'manual') pending.add(key)
      if (mode !== 'poll' || now >= due[key]) {
        last = now
        void read(key, mode)
      }
    }
  }

  const wake = () => {
    if (!document.hidden && Date.now() - last >= 3000) refresh('event')
    schedule()
  }
  document.addEventListener('visibilitychange', wake)
  window.addEventListener('focus', wake)
  refresh('poll')
  view.scan()
  return {
    refresh,
    dispose() {
      disposed = true
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', wake)
    },
  }
}

import { useCallback, useEffect, useState } from 'react'

type SharedEntry = {
  id: string
  refs: number
  data?: Report
  loading: boolean
  error: string
  watcher?: ReturnType<typeof watchQuota>
  subs: Set<() => void>
}

const sharedByTask = new Map<string, SharedEntry>()

export function useSharedQuota(id: string, online: boolean, onScan?: () => void) {
  const scanEvent = useCommittedCallback(() => onScan?.())
  const [, bump] = useState(0)

  useEffect(() => {
    if (!id || !online) return
    let entry = sharedByTask.get(id)
    if (!entry) {
      entry = {
        id,
        refs: 0,
        loading: false,
        error: '',
        subs: new Set(),
      }
      sharedByTask.set(id, entry)
    }
    entry.refs += 1
    const subscribed = entry
    const notify = () =>
      subscribed.subs.forEach((fn) => {
        fn()
      })
    const listener = () => bump((n) => n + 1)
    entry.subs.add(listener)

    if (!entry.watcher) {
      entry.watcher = watchQuota(id, {
        merge: (part) => {
          subscribed.data = { ...subscribed.data, ...part } as Report
          notify()
        },
        busy: (b) => {
          subscribed.loading = b
          notify()
        },
        fail: (err) => {
          subscribed.error = err
          notify()
        },
        scan: () => {
          scanEvent()
        },
      })
    } else {
      listener()
    }

    return () => {
      const cur = sharedByTask.get(id)
      if (!cur) return
      cur.subs.delete(listener)
      cur.refs -= 1
      if (cur.refs <= 0) {
        cur.watcher?.dispose()
        sharedByTask.delete(id)
      }
    }
  }, [id, online, scanEvent])

  const entry = id ? sharedByTask.get(id) : undefined
  const trigger = useCallback(
    (silent: boolean) => {
      const cur = id ? sharedByTask.get(id) : undefined
      cur?.watcher?.refresh(silent ? 'event' : 'manual')
    },
    [id]
  )

  return {
    data: entry?.data,
    loading: Boolean(entry?.loading),
    error: entry?.error || '',
    refresh: trigger,
  }
}
