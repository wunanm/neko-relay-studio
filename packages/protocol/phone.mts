import * as z from 'zod/v4/mini'
import { taskStatus } from './enums.mts'

// An approval may finish a disk transaction before replying. Ordinary calls stay short.
export const phoneApprovalWaitMs = 120_000

const opt = z.optional,
  array = z.array,
  text = z.string(),
  id = text.check(z.minLength(1)),
  flag = z.boolean(),
  count = z.int().check(z.minimum(0)),
  strings = array(text)
const channel = { id, kind: z.enum(['group', 'direct']), title: text, pin: opt(count) }
const ref = { id, title: text }
const pairRights = { chat: flag, approve: flag, amend: flag, write: flag, member: z.nullable(id) }
export const phoneRights = z.strictObject({ ...pairRights, planOnly: opt(flag) })
export const phoneRequest = z.lazy(() =>
  z.union([
    z.strictObject({ action: z.enum(['status', 'renew', 'stop', 'exportCertificate', 'forgetPhones']) }),
    z.strictObject({ action: z.literal('revoke'), id }),
    z.strictObject({
      action: z.literal('allow'),
      id,
      check: id,
      ...pairRights,
      remember: opt(flag),
      rememberAccess: opt(flag),
    }),
    z.strictObject({
      action: z.literal('start'),
      remember: opt(flag),
      address: id,
      hours: z.number(),
      task: id,
      channels: opt(strings),
    }),
    z.strictObject({
      action: z.literal('start'),
      remember: opt(flag),
      address: id,
      hours: z.number(),
      task: opt(id),
      channels: strings,
    }),
  ])
)
const device = z.object({
  canRemember: opt(flag),
  remembered: opt(flag),
  subnetPrefix: opt(text),
  resumed: opt(flag),
  id,
  check: opt(text),
  until: count,
  ip: text,
  rights: opt(phoneRights),
})
const phoneChannel = z.object(channel)
export const phoneStatus = z.lazy(() =>
  z.object({
    persistent: opt(flag),
    trustError: opt(flag),
    remembered: opt(count),
    caFingerprint: opt(text),
    cooldown: count,
    addresses: opt(array(z.object({ name: text, address: id }))),
    availableChannels: opt(array(phoneChannel)),
    channels: opt(strings),
    task: opt(text),
    title: opt(text),
    url: opt(text),
    code: z.nullish(text),
    pinUntil: opt(count),
    until: opt(count),
    fingerprint: opt(text),
    devices: opt(array(device)),
    members: opt(array(z.object({ id, name: text }))),
  })
)
export type PhoneRights = z.infer<typeof phoneRights>
export type PhoneRequest = z.infer<typeof phoneRequest>
export type PhoneDevice = z.infer<typeof device>
export type PhoneChannel = z.infer<typeof phoneChannel>
export type PhoneStatus = z.infer<typeof phoneStatus>

// Project only the fields a phone uses. Unknown desktop metadata is never forwarded.
const seat = z.lazy(() =>
  z.object({
    id,
    key: id,
    name: text,
    ready: flag,
    canRelay: flag,
    role: opt(text),
    avatar: opt(text),
  })
)
const room = z.object({ ...channel, revision: count, members: array(seat) })
const optionalText = opt(text)
const message = z.lazy(() =>
  z.object({
    id,
    at: text,
    text,
    kind: id,
    sender: optionalText,
    target: optionalText,
    thread: optionalText,
    quote: optionalText,
    collapsed: opt(flag),
    unconfirmed: opt(flag),
    transferable: opt(flag),
    batch: opt(flag),
    roundtable: opt(flag),
    delivery: opt(z.object({ id: opt(id), title: text, files: opt(count) })),
    relay: opt(
      z.object({
        root: id,
        kind: id,
        author: optionalText,
        reason: optionalText,
        reviewer: z.nullish(text),
        limit: opt(count),
        calls: opt(count),
        mode: optionalText,
        continuation: optionalText,
        question: opt(z.object({ prompt: optionalText, options: opt(strings) })),
      })
    ),
  })
)
const activity = z.lazy(() =>
  z.object({
    key: id,
    target: id,
    partial: optionalText,
    canCancel: flag,
    phase: optionalText,
    started: opt(count),
    seq: opt(count),
    relay: opt(z.object({ root: id })),
  })
)
const delta = {
  messages: opt(array(message)),
  activity: opt(array(activity)),
  chunk: opt(z.object({ key: id, offset: count, text })),
}
const roomDelta = z.strictObject(delta)
export const phoneFrame = z
  .strictObject({ ...delta, snapshot: opt(roomDelta), resumed: opt(z.literal(true)) })
  .check(
    z.refine((frame) => {
      const data = !!(frame.messages || frame.activity || frame.chunk)
      return Number(!!frame.snapshot) + Number(!!frame.resumed) + Number(data) === 1
    })
  )
const progress = z.object({ done: count, total: count }).check(z.refine((x) => x.done <= x.total))
const base = { ...ref, status: taskStatus, progress: opt(progress) }
const taskRef = z.object(base)
const task = z.lazy(() =>
  z.object({
    ...base,
    labels: opt(z.record(text, text)),
    command: text,
    updatedAt: id,
    version: count,
    maxCalls: count,
    calls: count,
    amend: flag,
    amendFinal: opt(flag),
    gate: z.nullish(
      z.strictObject({ gate: z.enum(['plan', 'merge']), reason: text, digest: optionalText, write: flag })
    ),
    usage: array(z.nullable(count)),
    targets: opt(strings),
    references: opt(strings),
    partial: opt(flag),
    nodes: array(z.object({ member: z.nullish(text), status: id, goal: text, files: opt(strings) })),
    activity: array(
      z.object({
        member: optionalText,
        status: id,
        at: text,
        summary: optionalText,
        quota: z.nullish(z.number()),
      })
    ),
    events: array(z.object({ status: optionalText, phone: opt(flag), at: text })),
    checks: array(z.object({ name: text, status: text })),
    files: array(z.object({ file: id, before: text, content: text })).check(z.maxLength(60)),
  })
)
const rights = z.strictObject({
  chat: opt(flag),
  approve: opt(flag),
  amend: opt(flag),
  write: opt(flag),
  member: z.nullish(id),
  planOnly: opt(flag),
})
export const phoneSnapshot = z.lazy(() =>
  z.strictObject({
    channels: opt(array(room)),
    rights,
    task: z.nullish(task),
    tasks: array(taskRef),
    until: count,
    revision: id,
  })
)
export const phoneSync = z.union([
  phoneSnapshot,
  z.strictObject({ check: id }),
  z.strictObject({ unchanged: z.literal(true) }),
])
export const phoneAction = z.lazy(() =>
  z.object({
    proof: opt(id),
    id: opt(id),
    challenge: opt(id),
    check: opt(id),
    left: opt(z.literal(true)),
    accepted: opt(z.literal(true)),
    key: opt(id),
  })
)
export type Seat = z.infer<typeof seat>
export type Channel = z.infer<typeof room>
export type Message = z.infer<typeof message>
export type Activity = z.infer<typeof activity>
export type Delta = z.infer<typeof roomDelta>
export type RoomFrame = z.infer<typeof phoneFrame>
export type Rights = z.infer<typeof rights>
export type TaskRef = z.infer<typeof taskRef>
export type Task = z.infer<typeof task>
export type Snapshot = z.infer<typeof phoneSnapshot>
