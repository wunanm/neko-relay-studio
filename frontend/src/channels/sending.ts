import { useSyncExternalStore } from 'react'
import type { RelayProgress } from './api'

type Outgoing = {
  batch?: string
  relay?: RelayProgress
  key: string
  thread: string
  target?: string
  text: string
  started: number
}

// Requests survive a switch to another room or to the workbench. Never persist
// a grant or infer permission for a new send from an in-flight request.
const requests = new Map<string, Outgoing[]>()
const listeners = new Set<() => void>()
const empty: Outgoing[] = []
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export function useSending(id: string) {
  const pending = useSyncExternalStore(subscribe, () => requests.get(id) ?? empty)
  function change(edit: (old: Outgoing[]) => Outgoing[]) {
    const next = edit(requests.get(id) ?? empty)
    if (next.length) requests.set(id, next)
    else requests.delete(id)
    for (const listener of listeners) listener()
  }
  return [pending, change] as const
}
