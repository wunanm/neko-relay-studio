import { ensureValue } from '../viewValues'
import type { TerminalPacket, TerminalRow } from './core'

// One EventSource per window. Some network failures close EventSource permanently.
// Opening a new connection always invalidates the last read, even for an unchanged task timestamp.
export function observationStream(
  url: string,
  bind: (source: EventSource) => void,
  change: (ready: boolean) => void
) {
  let current: EventSource | undefined,
    retry = 0,
    watch = 0,
    backoff = 1000,
    closed = false
  function disconnect() {
    window.clearTimeout(watch)
    current?.close()
    current = undefined
  }
  function lost() {
    disconnect()
    change(false)
    if (!retry && !closed) {
      retry = window.setTimeout(connect, backoff)
      backoff = Math.min(backoff * 2, 15000)
    }
  }
  function connect() {
    window.clearTimeout(retry)
    retry = 0
    if (closed || current) return
    current = new EventSource(url)
    const source = current
    const beat = () => {
      if (current !== source) return
      window.clearTimeout(watch)
      watch = window.setTimeout(lost, 40000)
    }
    source.addEventListener('open', () => {
      if (current !== source) return
      backoff = 1000
      beat()
      change(true)
    })
    source.addEventListener('error', () => {
      if (current === source) lost()
    })
    source.addEventListener('neko_heartbeat', beat)
    beat()
    bind(source)
  }
  window.addEventListener('online', connect)
  window.addEventListener('offline', lost)
  connect()
  return () => {
    closed = true
    disconnect()
    window.clearTimeout(retry)
    window.removeEventListener('online', connect)
    window.removeEventListener('offline', lost)
  }
}

// Bound each workspace independently. A busy member cannot evict another member's rows.
export function recent(rows: TerminalRow[]) {
  const unique = new Map<number, TerminalRow>()
  for (const r of rows) unique.set(r.seq, r)
  const sorted = [...unique.values()].sort((a, b) => a.seq - b.seq).slice(-64)
  let size = 0
  for (let i = sorted.length - 1; i >= 0; i--) {
    size += sorted[i].text.length
    if (size > 6144) return sorted.slice(i + 1)
  }
  return sorted
}

export const laneKey = (id: string, agent: string, node: string, workspace?: string) =>
  JSON.stringify([id, agent, node, workspace])
export type Lanes = Map<string, TerminalRow[]>
export function collect(previous: Lanes, batch: TerminalPacket[]) {
  const lanes = new Map(previous)
  const changed = new Map<string, TerminalRow[]>()
  for (const p of batch) {
    const key = laneKey(p.invocationId, p.agentId, p.nodeId, p.workspaceId)
    if (!changed.has(key)) changed.set(key, [])
    changed.get(key)?.push(p.row)
  }
  for (const [key, rows] of changed) {
    const next = recent([...(lanes.get(key) ?? []), ...rows])
    lanes.delete(key)
    lanes.set(key, next)
    while (lanes.size > 32) lanes.delete(ensureValue(lanes.keys().next().value, 'lanes.keys(.next().value'))
  }
  return lanes
}

// Coalesce invalidations while a snapshot is in flight. A long read cannot be
// starved by a steady stream of events. Always take one trailing read if dirty.
export function snapshotPump(load: () => Promise<void>) {
  let stopped = false,
    busy = false,
    dirty = false,
    timer = 0
  async function run() {
    timer = 0
    if (stopped) return
    busy = true
    dirty = false
    try {
      await load()
    } finally {
      busy = false
      if (dirty && !stopped) timer = window.setTimeout(run, 160)
    }
  }
  return {
    request() {
      dirty = true
      if (!busy && !timer && !stopped) timer = window.setTimeout(run, 32)
    },
    stop() {
      stopped = true
      window.clearTimeout(timer)
    },
  }
}
