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
  // Fold only the actual system receipt for an anchored, finished job in
  // this stream. History without an anchor still needs a standalone delivery.
  const done = new Set(cards.filter((task) => task.status === 'completed').map((task) => task.id))
  const deliveries = new Map<string, Message>()
  for (const message of messages) {
    if (
      message.kind === 'delivery' &&
      message.sender === 'system' &&
      message.delivery &&
      done.has(message.delivery.id)
    )
      deliveries.set(message.delivery.id, message)
  }
  const rows: ({ task: Job; delivery?: Message } | { message: Message })[] = []
  const insert = (task: Job) => {
    const delivery = deliveries.get(task.id)
    rows.push(delivery ? { task, delivery } : { task })
  }
  let next = 0
  for (const message of messages) {
    while (next < cards.length && (cards[next].createdAt ?? '') < message.at) insert(cards[next++])
    if (!message.delivery || deliveries.get(message.delivery.id) !== message) rows.push({ message })
  }
  while (next < cards.length) insert(cards[next++])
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
