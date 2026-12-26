import { useSyncExternalStore } from 'react'
import type { Running } from '../channels/api'

const listeners = new Set<() => void>()
let active: Running[] = []
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
function publish(next: Running[]) {
  active = next
  for (const listener of listeners) listener()
}
function running(value: unknown): value is Running {
  const job = value as Running | undefined
  return (
    typeof job?.channelId === 'string' &&
    typeof job.target === 'string' &&
    typeof job.relay?.root === 'string' &&
    Array.isArray(job.relay.members)
  )
}
// Keep the last state outside the mounted view. Switching to the desk or
// lazy-loading the inbox must not lose an already received initial frame.
export function applyRelayState({ snapshot, channelId, relays }: Record<string, unknown>) {
  if (Array.isArray(snapshot) && snapshot.every(running)) return publish(snapshot)
  if (
    typeof channelId !== 'string' ||
    !Array.isArray(relays) ||
    !relays.every((job) => running(job) && job.channelId === channelId)
  )
    return
  publish([...active.filter((job) => job.channelId !== channelId), ...relays])
}
export function clearRelayState() {
  if (active.length) publish([])
}
export const getRelayState = () => active
export const useRelayState = () => useSyncExternalStore(subscribe, getRelayState)
