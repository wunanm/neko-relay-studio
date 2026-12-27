import type { ResponseOf } from '../../../packages/protocol/index.mts'
import type { Job, Message } from './api'
export type Progress = ResponseOf<'executionProgress'>
export type Step = Progress['nodes'][number]

// Preserve the message sequence (including paired turns) and insert a card at
// its creation time. A later status change must never move it past newer chat.
export function timeline(messages: Message[], tasks: Job[], thread: string) {
  const cards = tasks
    .filter((task) => task.executionThread === thread)
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
  const rows: ({ task: Job } | { message: Message })[] = []
  let next = 0
  for (const message of messages) {
    while (next < cards.length && (cards[next].createdAt ?? '') < message.at)
      rows.push({ task: cards[next++] })
    rows.push({ message })
  }
  while (next < cards.length) rows.push({ task: cards[next++] })
  return rows
}

export function graphLayers(steps: Step[]) {
  const done = new Set<string>()
  const columns: Step[][] = []
  let remaining = steps
  while (remaining.length) {
    const ready = remaining.filter((step) => step.dependsOn.every((id) => done.has(id)))
    if (!ready.length) return [...columns, remaining]
    columns.push(ready)
    for (const step of ready) done.add(step.id)
    remaining = remaining.filter((step) => !done.has(step.id))
  }
  return columns
}
