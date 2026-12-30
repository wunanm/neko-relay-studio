import * as z from 'zod/v4/mini'

import { type TaskStatus, taskStatus } from './enums.mts'

export { type TaskStatus, taskStatus }
export const actionName = z.enum([
  'cancel',
  'cancelProgress',
  'pause',
  'resume',
  'plan',
  'planReady',
  'approval',
  'start',
  'verify',
  'verified',
  'invalidate',
  'requestRevision',
  'fail',
])
export type WorkflowAction = z.infer<typeof actionName>
const origins: Partial<Record<WorkflowAction, TaskStatus[]>> = {
  cancelProgress: ['cancelling'],
  resume: ['paused'],
  plan: ['draft', 'blocked', 'verifying'],
  planReady: ['planning'],
  approval: ['awaiting_approval', 'awaiting_merge_approval'],
  start: ['queued'],
  verify: ['running'],
  verified: ['verifying'],
  invalidate: ['queued', 'awaiting_approval', 'awaiting_merge_approval'],
  requestRevision: ['running', 'paused', 'verifying'],
}
const terminal = new Set<TaskStatus>(['completed', 'cancelled', 'rejected', 'failed', 'needs_revision'])

// This is only the structural guard. Hashes, grants, acceptance and quota remain
// server-side, in the transaction against the current version of the task.
export function canTransition(status: unknown, action: unknown) {
  const from = taskStatus.safeParse(status)
  const event = actionName.safeParse(action)
  if (!from.success || !event.success || terminal.has(from.data)) return false
  if (from.data === 'cancelling') return event.data === 'cancelProgress'
  if (event.data === 'pause') return !['paused', 'blocked', 'draft', 'testing'].includes(from.data)
  return origins[event.data]?.includes(from.data) ?? true
}
export const transitionSchema = z
  .object({ status: taskStatus, type: actionName })
  .check(z.refine(({ status, type }) => canTransition(status, type)))

const id = z.string().check(z.minLength(1))
const nonnegative = z.int().check(z.minimum(0))
const keys = z.array(z.object({ key: id, partial: z.optional(z.string()) }))
const receipt = z.object({ messageId: id })
const message = z.object({ id, kind: id, text: z.string() })
const channel = z.object({
  id,
  revision: nonnegative,
  kind: z.enum(['group', 'direct']),
  members: z.array(z.object({ id, key: id })),
})
const room = z.object({
  channel,
  messages: z.array(message),
  receipts: z.array(receipt),
  activity: z.optional(keys),
})
const chunk = z.object({ key: id, offset: nonnegative, text: z.string() })
// Frame kinds are exclusive. A malformed snapshot cannot fall through as a patch.
const snapshot = z.strictObject({ snapshot: room })
const invalidate = z.strictObject({ invalidate: z.literal(true) })
const resumed = z.strictObject({ resumed: z.literal(true) })
const delta = z.strictObject({
  activity: keys,
  channel: z.optional(channel),
  messages: z.optional(z.array(message)),
  receipts: z.optional(z.array(receipt)),
  chunk: z.optional(chunk),
})
export type ChannelFrame =
  | z.infer<typeof invalidate>
  | z.infer<typeof resumed>
  | z.infer<typeof snapshot>
  | z.infer<typeof delta>
export function validChannelFrame(frame: unknown): frame is ChannelFrame {
  if (!frame || typeof frame !== 'object') return false
  if ('invalidate' in frame) return invalidate.safeParse(frame).success
  if ('snapshot' in frame) return snapshot.safeParse(frame).success
  if ('resumed' in frame) return resumed.safeParse(frame).success
  const result = delta.safeParse(frame)
  if (!result.success) return false
  const { chunk, activity } = result.data
  return !chunk || activity.some((row) => row.key === chunk.key)
}
