// Zod already ships with the frontend. The backend bundle is self-contained.
import * as z from '../../frontend/node_modules/zod/v4/mini/index.js'

export const taskStatus = z.enum([
  'draft',
  'planning',
  'blocked',
  'awaiting_approval',
  'queued',
  'running',
  'paused',
  'reconnecting',
  'awaiting_test',
  'testing',
  'awaiting_selection',
  'verifying',
  'awaiting_merge_approval',
  'cancelling',
  'completed',
  'cancelled',
  'rejected',
  'failed',
  'needs_revision',
])
export type TaskStatus = z.infer<typeof taskStatus>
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
const resumed = z.strictObject({ resumed: z.literal(true) })
const delta = z.strictObject({
  activity: keys,
  channel: z.optional(channel),
  messages: z.optional(z.array(message)),
  receipts: z.optional(z.array(receipt)),
  chunk: z.optional(chunk),
})
export type ChannelFrame = z.infer<typeof resumed> | z.infer<typeof snapshot> | z.infer<typeof delta>
export function validChannelFrame(frame: unknown): frame is ChannelFrame {
  if (!frame || typeof frame !== 'object') return false
  if ('snapshot' in frame) return snapshot.safeParse(frame).success
  if ('resumed' in frame) return resumed.safeParse(frame).success
  const result = delta.safeParse(frame)
  if (!result.success) return false
  const { chunk, activity } = result.data
  return !chunk || activity.some((row) => row.key === chunk.key)
}

const live = z.object({ channelId: id, target: id, relay: z.object({ root: id, members: z.array(id) }) })
const globalEvents = {
  orchestration_snapshot: z.object({ taskId: id, status: taskStatus, updatedAt: id }),
  orchestration_event: z.object({ taskId: id, event: z.object({ kind: id }) }),
  orchestration_summary: z.object({ taskId: id, invocationId: id, summary: z.unknown() }),
  orchestration_terminal: z.object({ taskId: id, invocationId: id, row: z.object({}) }),
  relay_state: z.union([
    z.object({ snapshot: z.array(live) }),
    z.object({ channelId: id, relays: z.array(live) }),
  ]),
}
export type GlobalEvent = keyof typeof globalEvents
export function validGlobalEvent(name: string, data: unknown): data is Record<string, unknown> {
  return Object.hasOwn(globalEvents, name) && globalEvents[name as GlobalEvent].safeParse(data).success
}

const optionalText = z.optional(z.string())
const flag = z.optional(z.boolean())
const object = z.object({})
const account = z.object({ proxyPort: z.optional(z.union([z.number(), z.string(), z.null()])) })
const createChannel = z.object({
  action: z.enum(['create', 'edit']),
  kind: z.enum(['group', 'direct']),
  id: optionalText,
  revision: z.optional(nonnegative),
  title: id,
  groupHistory: flag,
  members: z
    .array(z.object({ id, key: id, role: z.nullish(z.string()) }))
    .check(z.minLength(1), z.maxLength(32)),
})
const changePreferences = z.object({
  action: z.enum(['project', 'pin', 'history', 'preset', 'relay', 'migrate', 'visibility', 'draft']),
  thread: optionalText,
  key: optionalText,
  path: z.nullish(z.string()),
  value: z.optional(z.unknown()),
  history: flag,
  pin: z.optional(nonnegative),
  relay: z.optional(z.unknown()),
})
const exploration = z.strictObject({ binding: id })
const messageBody = z.object({
  action: z.optional(z.enum(['cancel', 'withdraw'])),
  revision: z.optional(nonnegative),
  message: z.optional(z.string().check(z.refine((value) => value.trim().length <= 32000))),
  key: optionalText,
  target: z.nullish(z.string()),
  fresh: flag,
  groupHistory: flag,
  batch: z.nullish(id),
  quickKey: optionalText,
  libraryIds: z.optional(z.array(id)),
  relay: z.optional(object),
  explore: z.optional(exploration),
  quote: z.nullish(id),
  thread: z.nullish(id),
  regenerate: z.nullish(id),
  optionKey: z.nullish(id),
  incremental: flag,
  cards: flag,
  attachments: z.nullish(z.array(object).check(z.maxLength(6))),
})
const approve = z.object({
  gate: z.enum(['plan', 'merge']),
  decision: z.enum(['approve', 'reject']),
  expectedUpdatedAt: optionalText,
  planVersion: z.optional(nonnegative),
  planHash: optionalText,
  subjectHash: optionalText,
})
const taskCommand = z.object({ idempotencyKey: id })
const project = z.object({ workspacePath: id })
const query = (limit: number) => z.object({ query: z.string().check(z.minLength(1), z.maxLength(limit)) })
const change = z.object({ action: id })
const optionalChange = z.object({ action: optionalText })
type Rule = readonly [z.ZodMiniType, string?, string?, number?]
const post: Record<string, Rule> = {
  'workspace/tree': [project],
  'fs/pick-directory': [object],
  'check-bridge': [account],
  'cat-models': [account],
  assign: [z.object({ command: z.string().check(z.maxLength(6000)), files: z.array(z.unknown()) })],
  mcp: [optionalChange],
  skills: [optionalChange],
  extensions: [optionalChange],
  library: [optionalChange],
  'orchestration/channels': [createChannel, 'INVALID_CHANNEL', '请核对会话名称和成员配置。'],
  'orchestration/channels/detect': [z.object({ id }), 'INVALID_CHANNEL', '请选择接入。'],
  'orchestration/channels/search': [query(128), 'INVALID_QUERY', '请输入最多 128 字的搜索内容。'],
  'orchestration/search': [query(256), 'INVALID_QUERY', '请输入 1 到 256 字。'],
  'orchestration/project/inspect': [project, 'INVALID_PROJECT', '请选择工作目录。'],
  'orchestration/project/environment': [project, 'INVALID_PROJECT', '请选择工作目录。'],
  'orchestration/memory': [
    z.object({ workspacePath: id, action: z.enum(['list', 'save', 'forget']) }),
    'INVALID_MEMORY',
  ],
  'orchestration/memory/search': [
    z.object({ workspacePath: id, query: id, version: z.int() }),
    'INVALID_QUERY',
    '请输入检索内容和记忆版本。',
  ],
  'orchestration/context': [z.object({ workspacePath: id, query: z.string() }), 'INVALID_QUERY'],
  'orchestration/experience': [
    z.object({ action: id, expectedRevision: z.int(), confirmed: flag, lessonId: optionalText }),
    'INVALID_SETTING',
    '请确认要执行的经验设置操作。',
  ],
  'orchestration/budgets': [object, 'INVALID_BUDGET'],
  'orchestration/preferences': [
    z.object({ key: id, value: z.nullable(z.string()), ifMissing: flag }),
    'INVALID_PREFERENCES',
  ],
  'orchestration/ui-record': [
    z.object({ key: id, value: z.optional(z.union([object, z.array(z.unknown())])), ifMissing: flag }),
    'INVALID_PREFERENCES',
  ],
  'orchestration/recycle': [change, 'INVALID_RECYCLE'],
  'orchestration/stop-all': [
    z.object({ confirmed: z.literal(true) }),
    'LOCAL_ONLY',
    '请在本机确认停止全部任务。',
    403,
  ],
}
const channelPost: Record<string, Rule> = {
  files: [
    z.object({ taskId: optionalText, path: optionalText, binding: optionalText, taskDirectory: flag }),
    'INVALID_PATH',
  ],
  preferences: [changePreferences, 'INVALID_PREFERENCES'],
  standby: [z.object({ revision: z.int(), optionKey: id }), 'INVALID_CHANNEL'],
  room: [messageBody, 'INVALID_CHANNEL', '请核对收件人、消息（最多 32000 字）和附件（最多 6 个）。'],
}
const workspacePost: Record<string, Rule> = {
  attachments: [z.object({ data: id })],
  limits: [z.object({ force: flag, section: optionalText })],
  open: [z.object({ mode: id, relPath: optionalText, laneId: z.nullish(z.string()) })],
}
const taskChange =
  /^orchestration\/tasks(?:\/[^/]+\/(approval|scope|resolve|select|test|pause|resume|recover|replan|amend|cancel|reconcile|grants(?:\/[^/]+\/revoke)?))?$/
const commandRule: Rule = [taskCommand, 'MISSING_IDEMPOTENCY_KEY', '需要 idempotencyKey。']
function matchRule(path: string): Rule | undefined {
  if (Object.hasOwn(post, path)) return post[path]
  const group = path.match(/^orchestration\/channels\/[\w-]+\/(room|files|standby|preferences)$/)
  if (group) return channelPost[group[1]]
  const workspace = path.match(/^tasks\/[^/]+\/(open|attachments|limits)$/)
  if (workspace) return workspacePost[workspace[1]]
  if (/^orchestration\/tasks\/[^/]+\/git$/.test(path)) return [optionalChange]
  if (taskChange.test(path)) return commandRule
}
export type ApprovalRequest = z.infer<typeof approve>
export type ChannelRequest = z.infer<typeof createChannel>
export type RoomRequest = z.infer<typeof messageBody> & Record<string, unknown>
export type ChangePreferencesRequest = z.infer<typeof changePreferences>
export function validateRequest(method: string, pathname: string, input: unknown) {
  if (method !== 'POST' || !pathname.startsWith('/api/')) return
  const path = pathname.slice(5).split('?')[0]
  const rule = matchRule(path)
  if (!rule) return // Keep unsupported route and permission errors in the dispatcher.
  const [schema, code = 'INVALID_REQUEST', message = '请核对请求参数。', status = 400] = rule
  // Mixing the local library with project exploration is an invalid request,
  // regardless of the existence or state of the project binding.
  if (
    schema === messageBody &&
    input &&
    typeof input === 'object' &&
    'explore' in input &&
    input.explore != null &&
    'libraryIds' in input &&
    Array.isArray(input.libraryIds) &&
    input.libraryIds.length
  )
    throw Object.assign(Error('项目探索不能同时附带资料库。'), { status: 400, code: 'INVALID_CHANNEL' })
  if (
    schema === messageBody &&
    input &&
    typeof input === 'object' &&
    'explore' in input &&
    input.explore !== undefined &&
    !exploration.safeParse(input.explore).success
  )
    throw Object.assign(Error('请为本条消息授权已关联项目。'), { status: 403, code: 'INVALID_PROJECT_GRANT' })
  if (!schema.safeParse(input).success) throw Object.assign(Error(message), { status, code })
  if (rule === commandRule && path.endsWith('/approval') && !approve.safeParse(input).success)
    throw Object.assign(Error('审批类型或决定无效。'), { status: 400, code: 'INVALID_APPROVAL' })
  // Preserve original field order and unknown fields for idempotency and domain-level checks.
}
