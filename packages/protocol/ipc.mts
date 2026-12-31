import * as z from 'zod/v4/mini'
import { phoneRequest, phoneStatus } from './phone.mts'
import { parseResponse } from './rpc.mts'

const opt = z.optional,
  array = z.array,
  str = z.string(),
  id = str.check(z.minLength(1)),
  num = z.number(),
  int = z.int(),
  bool = z.boolean(),
  text = opt(str),
  flag = opt(bool),
  strings = array(str)
const backup = z.object({
  id,
  version: str,
  tasks: num,
  memory: num,
  busy: num,
  bytes: num,
  reason: str,
  createdAt: str,
})
export const maintenanceStatus = z.object({
  localMemory: flag,
  mode: z.enum(['test', 'release', 'unsigned']),
  version: str,
  auto: bool,
  source: str,
  previous: text,
  progress: str,
  checkedAt: opt(num),
  message: text,
  candidate: text,
  selected: opt(backup),
  canRestore: flag,
  cached: flag,
  backups: array(backup),
})
const driver = z.lazy(() =>
  z.object({
    id,
    label: str,
    configured: bool,
    model: text,
    executable: text,
    hasKey: flag,
    acp: flag,
  })
)
const member = z.lazy(() =>
  z.object({
    cli: opt(z.object({ stream: bool, resume: bool, workspace: bool, tools: bool, receipt: str })),
    id,
    provider: str,
    model: str,
    name: str,
    enabled: bool,
    remaining: opt(num),
    custom: flag,
    effort: text,
    base: text,
    hasKey: flag,
    reason: text,
    status: str,
    checkedAt: text,
  })
)
const memberInfo = z.lazy(() =>
  z.object({
    drivers: opt(array(driver)),
    choice: opt(z.object({ id, ticket: id, file: str })),
    discovery: opt(
      z.object({ choices: array(z.object({ id, ticket: id, label: str, models: strings })), hint: str })
    ),
    members: array(member),
    done: bool,
    encryption: bool,
    unreadable: bool,
  })
)
const environment = z.lazy(() =>
  z.object({
    node: str,
    git: z.optional(
      z.pipe(
        z.nullable(str),
        z.transform((v) => v ?? undefined)
      )
    ),
    codex: bool,
    agy: bool,
    shell: str,
  })
)
const pkg = {
  id,
  kind: z.enum(['plugin', 'acp']),
  name: str,
  description: text,
  publisher: text,
  source: text,
  file: text,
  args: opt(strings),
  hash: str,
  fingerprint: str,
  version: str,
  previous: text,
  permissions: strings,
  checklist: opt(strings),
  draft: text,
}
const stats = z.object({ total: num, running: num, waiting: num, failed: num })
const extensionInfo = z.lazy(() =>
  z.object({
    items: array(z.object({ ...pkg, enabled: bool, grants: strings, revision: str, previousHash: text })),
    preview: opt(z.object({ ...pkg, token: id, added: strings })),
    result: opt(z.object({ id, checklist: opt(strings), stats: opt(stats), draft: text })),
    message: text,
  })
)
const position = z.nullish(z.strictObject({ task: id, call: str }))
const terminalFields = { id, slot: opt(int), sessionId: text, seq: int, chunk: text, exitCode: opt(int) }
const terminalOutput = z.strictObject(terminalFields)
const terminalReply = z.lazy(() =>
  z.nullish(
    z.object({ ...terminalFields, shell: str, tail: str, cwd: str, callId: str, preview: bool, login: bool })
  )
)
const point = z.strictObject({ name: id, x: num, y: num })
const inspect = z.lazy(() =>
  z.object({
    type: z.enum(['node', 'python', 'go', 'rust', 'mixed', 'unknown']),
    partial: bool,
    pythonConfigured: bool,
    pytestConfigured: flag,
    candidates: array(
      z.object({
        id: z.enum(['node', 'python', 'go', 'rust']),
        kind: z.enum(['manifest', 'source']),
        evidence: strings,
        modes: array(z.unknown()),
        tools: opt(array(z.object({ name: str, located: bool }))),
      })
    ),
  })
)
const preparation = z.lazy(() =>
  z.object({
    digest: str,
    file: str,
    prepared: bool,
    engine: str,
    online: bool,
    source: str,
    packages: strings,
    reused: flag,
  })
)
const catalog = array(z.object({ key: str, dir: str, name: str, command: str, hash: str, hooks: strings }))
const change = z.lazy(() =>
  z.object({
    path: str,
    type: str,
    kind: opt(z.enum(['source', 'operation', 'dependency', 'test', 'other'])),
    renamePeer: text,
    allowed: bool,
    before: text,
    value: z.nullish(str),
    bytes: num,
  })
)
const scopePreview = z.lazy(() =>
  z.object({
    rows: array(
      z.object({
        callId: id,
        agentId: id,
        nodeId: id,
        revision: int,
        outsideCount: int,
        changes: array(change),
      })
    ),
    digest: id,
  })
)
const nullable = z.nullable(str)
const conflict = z.lazy(() =>
  z.object({
    id,
    start: int,
    end: int,
    before: nullable,
    options: array(z.object({ nodeId: id, text: nullable })),
  })
)
const writebackPreview = z.lazy(() =>
  z.object({
    review: opt(z.object({ subjectHash: id, digest: id, choices: array(z.object({ id, nodeId: id })) })),
    revisions: opt(array(z.object({ file: str, before: nullable, after: nullable }))),
    pending: opt(array(z.object({ file: str, conflicts: array(conflict) }))),
    diskHash: text,
    batches: opt(array(z.object({ id, files: strings, bytes: num, changes: num }))),
  })
)
const previewBinding = { expectedUpdatedAt: id, subjectHash: id, planVersion: int, planHash: id }
const typePreview = z.lazy(() =>
  z.strictObject({
    ...previewBinding,
    id,
    workspaceIdentity: id,
    baselineHash: id,
    checkedAt: id,
    status: z.enum(['passed', 'partial', 'failed', 'unavailable']),
    detail: str,
    files: strings,
  })
)
const record = z.record(str, z.unknown())
const project = z.lazy(() =>
  z.union([
    z.strictObject({ action: z.enum(['inspect', 'catalog']), root: id }),
    z.strictObject({
      action: z.literal('preparePython'),
      root: id,
      body: z.strictObject({ digest: text, confirmed: bool, online: bool }),
    }),
    z.strictObject({ action: z.literal('scopePreview'), id }),
    z.strictObject({
      action: z.literal('typePreview'),
      id,
      body: z.strictObject({ ...previewBinding, reviewedProjectTypes: z.literal(true) }),
    }),
    z.strictObject({
      action: z.literal('writebackPreview'),
      id,
      body: z.strictObject({
        expectedUpdatedAt: id,
        subjectHash: text,
        choices: opt(array(z.object({ id, nodeId: id }))),
        diskHash: text,
      }),
    }),
    z.strictObject({ action: z.literal('launch'), body: record }),
    z.strictObject({
      action: z.enum(['approval', 'test', 'resolve', 'scope']),
      id,
      body: z.looseObject({ idempotencyKey: id }),
    }),
  ])
)
const members = z.lazy(() =>
  z.strictObject({
    action: z.enum([
      'list',
      'environment',
      'permit',
      'discoverDrivers',
      'chooseDriver',
      'saveDriver',
      'removeDriver',
      'checkDriver',
      'smokeDriver',
      'finish',
      'save',
      'configure',
      'toggle',
      'test',
      'remove',
    ]),
    id: text,
    task: opt(record),
    bindings: opt(strings),
    key: text,
    name: text,
    model: text,
    base: text,
    effort: text,
    enabled: flag,
    allTiers: flag,
    ticket: text,
    discovery: text,
    executable: text,
    path: text,
  })
)
const requests = {
  maintenance: z.strictObject({
    action: z.enum([
      'status',
      'backup',
      'import',
      'open',
      'feed',
      'folder',
      'auto',
      'check',
      'package',
      'previous',
      'dismiss',
      'restore',
      'install',
      'localMemory',
    ]),
    version: text,
    enabled: flag,
    local: flag,
    id: text,
    url: text,
  }),
  extensions: z.strictObject({
    op: z.enum([
      'list',
      'preview',
      'install',
      'enable',
      'disable',
      'remove',
      'rollback',
      'run',
      'probe',
      'grant',
      'revoke',
    ]),
    id: text,
    revision: text,
    raw: text,
    confirm: flag,
    token: text,
    permission: text,
  }),
  phone: phoneRequest,
  members,
  project,
  terminalPosition: position,
  terminal: z.strictObject({
    op: z.enum(['start', 'attach', 'switch', 'write', 'resize', 'stop']),
    id,
    slot: opt(int),
    callId: text,
    login: flag,
    sessionId: text,
    rows: opt(int),
    cols: opt(int),
    data: text,
  }),
  releasePicker: z.strictObject({ name: id }),
  inspectElement: point,
  pickElement: point,
  pickDirectory: z.undefined(),
  previewDocument: str.check(z.minLength(1), z.maxLength(8 * 1024 * 1024)),
  openExternal: id,
}
const replies = {
  maintenance: maintenanceStatus,
  extensions: extensionInfo,
  phone: phoneStatus,
  terminalPosition: position,
  terminal: terminalReply,
  inspectElement: z.object({ left: num, top: num, width: num, height: num }),
  releasePicker: z.undefined(),
  pickElement: z.object({ image: id, text: str }),
  pickDirectory: z.nullable(str),
  previewDocument: str.check(z.regex(/^neko-preview:\/\/document\/[a-f0-9]{64}$/)),
  openExternal: z.undefined(),
}
const previews = { inspect, preparePython: preparation, catalog, writebackPreview, scopePreview, typePreview }
const pushes = {
  terminalOutput,
  previewFailed: id,
  maintenanceChanged: maintenanceStatus,
  phoneChanged: phoneStatus,
}
export type DesktopAction = keyof typeof requests
export type DesktopPush = keyof typeof pushes
export const desktopChannels = Object.keys(requests)
function parse<T>(schema: z.ZodMiniType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw Error('桌面通信数据不符合约定。请检查版本或刷新重试。')
  return result.data
}
export function desktopPush(topic: DesktopPush, value: unknown) {
  return parse<unknown>(pushes[topic], value)
}
// Sender origin checks belong in the main process, before this boundary.
// Match each awaited response to its own validated request, never a mutable last action.
export async function desktopInvoke(name: DesktopAction, input: unknown, run: (body: unknown) => unknown) {
  if (name === 'project') {
    const body = parse(project, input)
    const reply = await run(body)
    switch (body.action) {
      case 'inspect':
      case 'catalog':
      case 'preparePython':
      case 'scopePreview':
      case 'typePreview':
      case 'writebackPreview':
        return parse<unknown>(previews[body.action], reply)
      default:
        return parseResponse(body.action === 'launch' ? 'create' : body.action, reply)
    }
  }
  if (name === 'members') {
    const body = parse(members, input)
    if (body.action === 'permit' && (!body.bindings || !body.task)) throw Error('请重新确认工友连接。')
    const reply = await run(body)
    if (body.action === 'permit') return parse(z.undefined(), reply)
    if (body.action === 'environment') return parse(environment, reply)
    return parse(memberInfo, reply)
  }
  const body = parse<unknown>(requests[name], input)
  return parse<unknown>(replies[name], await run(body))
}
type MemberInfo = z.infer<typeof memberInfo>
type Projects = { [K in keyof typeof previews]: z.infer<(typeof previews)[K]> }
export type DesktopReplies = {
  maintenance: z.infer<typeof maintenanceStatus>
  extensions: z.infer<typeof extensionInfo>
  members: MemberInfo
  environment: z.infer<typeof environment>
  projects: Projects
}
export type ShellMessage = z.infer<typeof terminalOutput>
export interface ProjectCall {
  <K extends keyof Projects>(input: { action: K; [field: string]: unknown }): Promise<Projects[K]>
  (input: Record<string, unknown>): Promise<unknown>
}
export interface MemberCall {
  (input: { action: 'environment' }): Promise<DesktopReplies['environment']>
  (input: { action: 'permit'; bindings: string[]; task: unknown }): Promise<void>
  (input: Record<string, unknown>): Promise<MemberInfo>
}
