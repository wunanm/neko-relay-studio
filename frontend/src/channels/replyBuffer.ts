import type { Activity } from './api'

// Buffer token deltas by call. A receipt, phase or participant change still
// updates the room, while even the first token only wakes its own reply row.
export function createReplyBuffer() {
  const listeners = new Map<string, Set<() => void>>()
  let streamingChunks = new Map<string, string>()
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
    const previous = streamingChunks
    streamingChunks = new Map(jobs.map((job) => [job.key, job.partial]))
    for (const [key, group] of listeners)
      if ((streamingChunks.get(key) ?? '') !== (previous.get(key) ?? '')) for (const notify of group) notify()
  }
  return { subscribe, update, read: (key: string) => streamingChunks.get(key) ?? '' }
}
export function sameProgress(before: Activity[] = [], after: Activity[] = []) {
  return (
    before.length === after.length &&
    before.every((job, index) => {
      const next = after[index]
      return (
        job.key === next.key &&
        (job.phase === next.phase ||
          (job.phase !== 'stopping' && next.phase === 'streaming' && !!next.partial)) &&
        job.target === next.target &&
        job.thread === next.thread &&
        job.started === next.started &&
        JSON.stringify(job.relay) === JSON.stringify(next.relay)
      )
    })
  )
}
