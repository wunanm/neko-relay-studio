import type { Activity } from './api'

// Buffer token deltas by call. A receipt, phase or participant change still
// updates the room, while a second token only wakes its own reply row.
export function createReplyBuffer() {
  const listeners = new Map<string, Set<() => void>>()
  let text = new Map<string, string>()
  function subscribe(key: string, notify: () => void) {
    let group = listeners.get(key)
    if (!group) {
      group = new Set()
      listeners.set(key, group)
    }
    group.add(notify)
    return () => {
      group.delete(notify)
      if (!group.size) listeners.delete(key)
    }
  }
  function update(jobs: Activity[]) {
    const previous = text
    text = new Map(jobs.map((job) => [job.key, job.partial]))
    for (const [key, group] of listeners)
      if (text.get(key) !== previous.get(key)) for (const notify of group) notify()
  }
  return { subscribe, update, read: (key: string) => text.get(key) ?? '' }
}
export function sameProgress(before: Activity[] = [], after: Activity[] = []) {
  return (
    before.length === after.length &&
    before.every((job, index) => {
      const next = after[index]
      return (
        job.key === next.key &&
        job.phase === next.phase &&
        job.target === next.target &&
        job.thread === next.thread &&
        job.started === next.started &&
        !!job.partial === !!next.partial &&
        JSON.stringify(job.relay) === JSON.stringify(next.relay)
      )
    })
  )
}
