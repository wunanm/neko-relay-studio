import * as z from 'zod/v4/mini'
import { taskStatus } from './events.mts'

const id = z.string().check(z.minLength(1))
const nonnegative = z.int().check(z.minimum(0))
const live = z.object({ channelId: id, target: id, relay: z.object({ root: id, members: z.array(id) }) })
const globalEvents = {
  orchestration_snapshot: z.strictObject({
    taskId: id,
    status: taskStatus,
    updatedAt: id,
    planVersion: z.optional(nonnegative),
    members: z.optional(
      z.strictObject({ teamIds: z.optional(z.array(id)), author: z.nullish(id), reviewer: z.nullish(id) })
    ),
  }),
  orchestration_event: z.strictObject({ taskId: id, event: z.object({ kind: id }) }),
  orchestration_summary: z.strictObject({
    taskId: id,
    invocationId: id,
    summary: z.string().check(z.maxLength(2000)),
  }),
  orchestration_terminal: z.strictObject({
    taskId: id,
    invocationId: id,
    nodeId: id,
    agentId: id,
    workspaceId: id,
    row: z.strictObject({
      seq: z.int().check(z.minimum(1)),
      at: id,
      channel: z.enum(['stream', 'message', 'command', 'stdout', 'exit', 'tool', 'limit']),
      text: z.string().check(z.maxLength(6144)),
    }),
  }),
  orchestration_deferred: z.strictObject({ taskId: id, kind: id }),
  relay_state: z.union([
    z.object({ snapshot: z.array(live) }),
    z.object({ channelId: id, relays: z.array(live) }),
  ]),
}
export type GlobalEvent = keyof typeof globalEvents
export type GlobalEventData<Name extends GlobalEvent> = z.infer<(typeof globalEvents)[Name]>
export function validGlobalEvent<Name extends GlobalEvent>(
  name: Name,
  data: unknown
): data is GlobalEventData<Name>
export function validGlobalEvent(name: string, data: unknown): boolean
export function validGlobalEvent(name: string, data: unknown): boolean {
  return Object.hasOwn(globalEvents, name) && globalEvents[name as GlobalEvent].safeParse(data).success
}
