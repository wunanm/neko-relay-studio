import * as z from 'zod/v4/mini'
import { conversation, reviewedCompanion } from './conversation.mts'
import * as out from './responses.mts'
import { type ErrorSpec, get, once, post, queryRoute } from './route.mts'

const id = z.string().check(z.minLength(1))
const nonnegative = z.int().check(z.minimum(0))
const optionalText = z.optional(z.string())
const flag = z.optional(z.boolean())
const object = z.looseObject({})
const account = z.object({ proxyPort: z.optional(z.union([z.number(), z.string(), z.null()])) })
const createChannel = () =>
  z.object({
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
const changePreferences = () =>
  z.looseObject({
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
const attachment = z.object({ name: z.string(), text: optionalText, image: optionalText })
const messageBody = once(() =>
  z.looseObject({
    peer: optionalText,
    modelId: optionalText,
    attachment: z.optional(attachment),
    action: z.optional(z.enum(['cancel', 'withdraw'])),
    handoff: flag,
    context: flag,
    contextAt: optionalText,
    taskId: optionalText,
    resolveRound: optionalText,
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
    attachments: z.nullish(z.array(attachment).check(z.maxLength(6))),
  })
)
const approve = z.looseObject({
  gate: z.enum(['plan', 'merge']),
  decision: z.enum(['approve', 'reject']),
  expectedUpdatedAt: optionalText,
  planVersion: z.optional(nonnegative),
  planHash: optionalText,
  subjectHash: optionalText,
})
const taskCommand = z.looseObject({ idempotencyKey: id })
const project = z.looseObject({ workspacePath: id })
const query = (limit: number) => z.object({ query: z.string().check(z.minLength(1), z.maxLength(limit)) })
const str = z.string()
const strings = z.array(str)
const count = z.number()
const maybeCount = z.optional(count)
const operation = z.looseObject({ op: id })
const library = once(() =>
  z.looseObject({
    workspace: str,
    taskId: optionalText,
    id: optionalText,
    scope: optionalText,
    models: z.optional(strings),
    entry: maybeCount,
  })
)
const prefs = z.looseObject({ key: id, value: z.nullable(str), ifMissing: flag })
const uiRecord = () =>
  z.looseObject({
    key: id,
    value: z.optional(z.union([object, z.array(z.unknown())])),
    ifMissing: flag,
  })
const channelFiles = once(() =>
  z.looseObject({
    taskId: optionalText,
    path: optionalText,
    binding: optionalText,
    taskDirectory: flag,
  })
)
const mergeChoices = z.array(z.object({ id, nodeId: id }))
const writeback = z.object({ subjectHash: id, digest: id, choices: mergeChoices })
const command = once(() =>
  z.looseObject({
    gate: optionalText,
    decision: optionalText,
    reviewer: optionalText,
    idempotencyKey: id,
    expectedUpdatedAt: optionalText,
    planVersion: z.optional(nonnegative),
    planHash: optionalText,
    subjectHash: optionalText,
    reason: optionalText,
    note: optionalText,
    nodeId: optionalText,
    confirmFileOps: flag,
    reviewedBatches: z.optional(strings),
    reviewedExtras: z.optional(z.array(z.object({ path: str, hash: str }))),
    reviewedWriteback: z.optional(writeback),
    invocationIds: z.optional(strings),
    confirmedStopped: flag,
    invocationId: optionalText,
    reference: optionalText,
    outcome: optionalText,
  })
)
const creation = once(() =>
  z.looseObject({
    ...command().shape,
    workspacePath: z.optional(str),
    command: str,
    title: str,
    mode: str,
    launch: optionalText,
    channelId: optionalText,
    channelRevision: z.optional(nonnegative),
    conversation: z.optional(conversation),
    context: z.optional(z.looseObject({ images: z.optional(strings) })),
    memory: z.optional(z.object({ version: nonnegative, ids: strings })),
    planning: z.optional(
      z.looseObject({
        tiered: flag,
        native: flag,
        textOnly: flag,
        engineering: flag,
        files: z.optional(strings),
        references: z.optional(strings),
        test: optionalText,
        generateTests: flag,
        proposeFiles: flag,
        autoScopeLimit: z.optional(nonnegative),
        forbiddenPaths: z.optional(strings),
        directoryOps: z.optional(z.array(z.object({ from: str, to: str }))),
        fileOps: z.optional(
          z.array(
            z.object({ from: str, to: optionalText, kind: str, owner: optionalText, resolver: optionalText })
          )
        ),
        exploration: z.optional(z.object({ exclude: z.optional(strings) })),
      })
    ),
    approvalPolicy: z.optional(z.object({ plan: optionalText, merge: optionalText })),
    selection: z.optional(
      z.object({ candidates: z.optional(strings), preferred: z.optional(strings), autoHandoff: flag })
    ),
    collaboration: z.optional(z.object({ author: id, reviewer: id, maxReworks: maybeCount })),
    unknownResources: z.optional(z.object({ grantsAllowed: flag, allowedKinds: z.optional(strings) })),
    team: z.optional(
      z.object({
        mode: optionalText,
        size: maybeCount,
        members: z.optional(strings),
        parallelism: maybeCount,
        alternates: z.optional(strings),
        roles: z.optional(z.record(str, str)),
      })
    ),
    budgets: z.optional(
      z.object({
        maxCalls: maybeCount,
        maxWallMs: maybeCount,
        maxTokens: maybeCount,
        maxIntegrationTokens: maybeCount,
        maxCost: z.optional(z.object({ currency: str, amount: count })),
      })
    ),
    automation: z.optional(
      z.object({ autoDeliver: flag, maxReworks: maybeCount, visualReserve: maybeCount })
    ),
    preference: optionalText,
    singleAgent: optionalText,
    project: z.optional(
      z.looseObject({
        strategy: str,
        files: strings,
        members: strings,
        secondFiles: z.optional(strings),
        references: z.optional(strings),
        test: optionalText,
      })
    ),
    customPlan: z.optional(
      z.looseObject({
        nodes: z.array(z.looseObject({ id, role: str, dependsOn: strings, writeScope: strings })),
        strategy: str,
        schemaVersion: count,
        taskType: str,
        goal: str,
        complexity: str,
        risk: str,
        assumptions: strings,
        blockingQuestions: strings,
        acceptanceCriteria: z.array(z.object({ id })),
      })
    ),
  })
)
const preferencesError = ['INVALID_PREFERENCES'] as const
const channelError = ['INVALID_CHANNEL'] as const
const projectError = ['INVALID_PROJECT', '请选择工作目录。'] as const
const deliveryInput = () =>
  z.looseObject({
    action: z.enum(['preview', 'commit', 'draft']),
    files: z.optional(strings),
    digest: optionalText,
    confirmed: flag,
    confirmRepo: optionalText,
  })
const base = '/api/orchestration'
const tasks = `${base}/tasks`
const job = `${tasks}/:id`
const channels = `${base}/channels`
const channel = `${channels}/:id`
const task = '/api/tasks/:id'
const requireKey = ['MISSING_IDEMPOTENCY_KEY', '需要 idempotencyKey。'] as const
const invalidCommand = ['INVALID_COMMAND', '请核对任务参数。'] as const
const approval = () =>
  z.looseObject({
    ...command().shape,
    ...approve.shape,
    reviewedCompanion: z.optional(reviewedCompanion),
    reviewedProjectTypes: z.optional(z.literal(true)),
  })
const experience = () =>
  z.looseObject({
    action: id,
    expectedRevision: z.int(),
    confirmed: flag,
    lessonId: optionalText,
  })
const recycle = z.looseObject({ action: id, ids: z.optional(strings), path: optionalText })
const scope = () =>
  z.looseObject({
    ...command().shape,
    expectedUpdatedAt: id,
    planVersion: nonnegative,
    digest: id,
    choices: z.array(z.object({ callId: id, action: id, files: strings, confirmRisk: flag })),
  })
const resolution = () => z.looseObject({ ...command().shape, conflictId: id, choices: mergeChoices })
const selection = () => z.looseObject({ ...command().shape, nodeId: id })
const amendment = () => z.looseObject({ ...command().shape, note: str, scope: optionalText, maxCalls: count })
const reconcile = () =>
  z.looseObject({
    ...command().shape,
    invocationId: id,
    reference: str,
    outcome: str,
    usage: z.optional(z.object({ input: count, output: count, cached: maybeCount, thinking: maybeCount })),
    confirmed: flag,
    adjustment: flag,
    billedCny: z.nullish(z.union([str, count])),
  })
const grant = () =>
  z.looseObject({
    ...command().shape,
    reason: str,
    kind: id,
    providerId: id,
    resourceKeys: strings,
    expiresAt: id,
    connection: z.object({ connectionId: id, accountKey: str, configVersion: z.union([str, count]) }),
    limits: z.object({ maxCalls: maybeCount, maxWallMs: maybeCount, maxTokens: maybeCount }),
    capId: optionalText,
  })
const revoke = () => z.looseObject({ ...command().shape, reason: str })
const messageError = ['INVALID_CHANNEL', '请核对收件人、消息（最多 32000 字）和附件（最多 6 个）。'] as const
function libraryRequest<const Op extends string>(op: Op) {
  return z.looseObject({ ...library().shape, op: z.literal(op) })
}
export const routes = {
  health: get('/api/health', out.health),
  models: get('/api/models', out.models),
  checkBridge: post('/api/check-bridge', account, () => z.object({ dsh: z.boolean() })),
  catModels: post('/api/cat-models', account, out.modelsList),
  assign: post(
    '/api/assign',
    () =>
      z.looseObject({
        command: str.check(z.maxLength(6000)),
        files: strings,
        pool: strings,
        difficulty: optionalText,
      }),
    out.assigned
  ),
  pickDirectory: post('/api/fs/pick-directory', object, () => z.object({ path: z.nullable(str) })),
  workspaceTree: post('/api/workspace/tree', project, out.tree),
  legacy: get('/api/tasks', out.legacy),
  file: queryRoute(`${task}/file`, () => z.object({ path: str, laneId: optionalText }), out.file),
  diff: queryRoute(`${task}/diff`, () => z.object({ laneId: optionalText }), out.diff),
  tree: queryRoute(`${task}/tree`, () => z.object({ laneId: optionalText }), out.tree),
  attachment: post(
    `${task}/attachments`,
    () => z.object({ data: id }),
    () => z.object({ id })
  ),
  limits: post(`${task}/limits`, () => z.object({ force: flag, section: optionalText }), out.limits),
  open: post(
    `${task}/open`,
    () => z.object({ mode: id, relPath: optionalText, laneId: z.nullish(str) }),
    out.opened
  ),
  mcp: post('/api/mcp', operation, out.mcp),
  skills: post('/api/skills', operation, out.skills),
  skillPreview: post('/api/skills', () => z.object({ op: z.literal('preview'), source: str }), out.preview),
  extensions: get('/api/extensions', out.extensions),
  extension: post(
    '/api/extensions',
    () => z.object({ op: id, id, permission: optionalText }),
    out.extensions
  ),
  overview: post('/api/extensions', () => z.object({ op: z.literal('run'), id, action: id }), out.summary),
  library: post(
    '/api/library',
    () => libraryRequest('list'),
    () => z.array(out.library)
  ),
  libraryInspect: post('/api/library', () => libraryRequest('inspect'), out.libraryEntry),
  libraryUpdate: post('/api/library', () => libraryRequest('update'), out.library),
  libraryDelete: post(
    '/api/library',
    () => libraryRequest('delete'),
    () => z.object({ ok: z.literal(true) })
  ),
  libraryUpload: post(
    '/api/library',
    () =>
      z.looseObject({
        workspace: str,
        name: id,
        folder: flag,
        scene: flag,
        ocr: flag,
        visual: flag,
        start: maybeCount,
        duration: maybeCount,
        interval: maybeCount,
        page: maybeCount,
        speech: flag,
      }),
    out.library
  ),
  preferences: get(`${base}/preferences`, out.values),
  savePreferences: post(`${base}/preferences`, prefs, out.saved, preferencesError),
  uiRead: post(`${base}/ui-record`, () => z.object({ key: id }), out.uiValue, preferencesError),
  uiWrite: post(`${base}/ui-record`, uiRecord, out.saved, preferencesError),
  search: post(`${base}/search`, () => query(256), out.search, ['INVALID_QUERY', '请输入 1 到 256 字。']),
  notifications: get(`${base}/notifications`, out.notifications),
  budgets: get(`${base}/budgets`, out.budgets),
  saveBudgets: post(`${base}/budgets`, out.budget, out.budgets, ['INVALID_BUDGET']),
  stop: post(`${base}/stop-all`, () => z.object({ confirmed: z.literal(true) }), out.stopped, [
    'LOCAL_ONLY',
    '请在本机确认停止全部任务。',
    403,
  ]),
  inspect: post(`${base}/project/inspect`, project, out.inspection, projectError),
  environment: post(
    `${base}/project/environment`,
    () => z.object({ workspacePath: id, planning: z.optional(z.record(str, z.unknown())) }),
    out.environment,
    projectError
  ),
  memory: post(
    `${base}/memory`,
    () =>
      z.object({
        workspacePath: id,
        action: z.enum(['list', 'save', 'forget']),
        version: maybeCount,
        id: optionalText,
        text: optionalText,
        taskId: optionalText,
      }),
    out.memory,
    ['INVALID_MEMORY']
  ),
  recall: post(
    `${base}/memory/search`,
    () => z.object({ workspacePath: id, query: id, version: z.int() }),
    out.recall,
    ['INVALID_QUERY', '请输入检索内容和记忆版本。']
  ),
  context: post(`${base}/context`, () => z.looseObject({ workspacePath: id, query: str }), out.scan, [
    'INVALID_QUERY',
  ]),
  experience: get(`${base}/experience`, out.experience),
  changeExperience: post(`${base}/experience`, experience, out.experience, [
    'INVALID_SETTING',
    '请确认要执行的经验设置操作。',
  ]),
  registry: get(`${base}/registry`, out.registry),
  cachedRegistry: get(`${base}/registry/cached`, out.registry),
  connections: get(`${base}/connections`, out.connections),
  history: get(tasks, out.history),
  task: get(job, out.taskRead),
  executionProgress: get(`${job}/progress`, out.executionProgress),
  ledger: get(`${job}/ledger`, out.ledger),
  taskEnvironment: get(`${job}/environment`, out.environment),
  comparison: get(`${job}/comparison`, out.comparison),
  screenshot: get(`${job}/screenshots/:imageId`, out.screenshot),
  terminal: get(`${job}/terminal/:invocationId`, out.terminal),
  terminalPage: get(`${job}/terminal/:invocationId/:before`, out.terminal),
  archivedRoom: get(`${job}/room`, out.archived),
  git: post(`${job}/git`, deliveryInput, out.git),
  create: post(tasks, creation, out.task, ['INVALID_TASK', '请检查标题、需求、任务模式和偏好。']),
  approval: post(`${job}/approval`, approval, out.task, ['INVALID_APPROVAL', '审批类型或决定无效。']),
  scope: post(`${job}/scope`, scope, out.task, invalidCommand),
  resolve: post(`${job}/resolve`, resolution, out.task, invalidCommand),
  select: post(`${job}/select`, selection, out.task, invalidCommand),
  test: post(`${job}/test`, command, out.task, invalidCommand),
  pause: post(`${job}/pause`, command, out.task, invalidCommand),
  resume: post(`${job}/resume`, command, out.task, invalidCommand),
  recover: post(`${job}/recover`, command, out.task, invalidCommand),
  replan: post(`${job}/replan`, command, out.task, invalidCommand),
  amend: post(`${job}/amend`, amendment, out.task, invalidCommand),
  cancel: post(`${job}/cancel`, command, out.task, invalidCommand),
  reconcile: post(`${job}/reconcile`, reconcile, out.task, invalidCommand),
  grants: post(`${job}/grants`, grant, out.task, invalidCommand),
  revoke: post(`${job}/grants/:grant/revoke`, revoke, out.task, invalidCommand),
  channels: get(channels, out.channels),
  local: get(`${channels}/local`, out.channels),
  running: get(`${channels}/running`, out.running),
  saveChannel: post(channels, createChannel, out.channel, ['INVALID_CHANNEL', '请核对会话名称和成员配置。']),
  detect: post(
    `${channels}/detect`,
    () => z.object({ id }),
    () => z.object({ result: str }),
    ['INVALID_CHANNEL', '请选择接入。']
  ),
  channelSearch: post(`${channels}/search`, () => query(128), out.hits, [
    'INVALID_QUERY',
    '请输入最多 128 字的搜索内容。',
  ]),
  room: get(`${channel}/room`, out.room),
  message: post(`${channel}/room`, messageBody, out.room, messageError),
  send: post(
    `${channel}/room`,
    () => z.looseObject({ ...messageBody().shape, incremental: z.literal(true) }),
    out.accepted,
    messageError
  ),
  activity: get(`${channel}/activity`, out.activity),
  standby: post(
    `${channel}/standby`,
    () => z.object({ revision: z.int(), optionKey: id }),
    () => z.object({ started: z.boolean() }),
    channelError
  ),
  files: post(`${channel}/files`, channelFiles, out.files, ['INVALID_PATH']),
  taskDirectory: post(
    `${channel}/files`,
    () => z.object({ ...channelFiles().shape, binding: id, taskDirectory: z.literal(true) }),
    out.directory,
    ['INVALID_PATH']
  ),
  channelPreferences: post(`${channel}/preferences`, changePreferences, out.channel, preferencesError),
  draft: post(
    `${channel}/preferences`,
    () => z.object({ action: z.literal('draft'), thread: optionalText }),
    out.draft,
    preferencesError
  ),
  saveDraft: post(
    `${channel}/preferences`,
    () =>
      z.object({
        action: z.literal('draft'),
        thread: optionalText,
        value: z.nullable(z.looseObject({ text: str })),
      }),
    out.saved,
    preferencesError
  ),
  recycle: get(`${base}/recycle`, out.recycle),
  changeRecycle: post(`${base}/recycle`, recycle, out.recycle, ['INVALID_RECYCLE']),
}
export type RouteName = keyof typeof routes
type Route<K extends RouteName> = (typeof routes)[K]
export type RequestOf<K extends RouteName> = z.output<Route<K>['request']>
export type ResponseOf<K extends RouteName> = z.output<Route<K>['response']>
export type ApprovalRequest = z.infer<typeof approve>
export type ChannelRequest = RequestOf<'saveChannel'>
export type RoomRequest = RequestOf<'message'>
export type ChangePreferencesRequest = RequestOf<'channelPreferences'>
export type CommandName = {
  [K in RouteName]: RequestOf<K> extends { idempotencyKey: string } ? K : never
}[RouteName]
export const commandNames = [
  'create',
  'approval',
  'scope',
  'resolve',
  'select',
  'test',
  'pause',
  'resume',
  'recover',
  'replan',
  'amend',
  'cancel',
  'reconcile',
  'grants',
  'revoke',
] as const satisfies readonly CommandName[]
type Params<Path extends string> = Path extends `${string}/:${infer Key}/${infer Rest}`
  ? Key | Params<`/${Rest}`>
  : Path extends `${string}/:${infer Key}`
    ? Key
    : never
type Fields<K extends RouteName> = Params<Route<K>['path']>
export type RequestOptions = {
  signal?: AbortSignal
  timeout?: number
  cache?: RequestCache
  keepalive?: boolean
}
type ArgumentsFor<K extends RouteName> = RequestOptions &
  ([Fields<K>] extends [never] ? { params?: never } : { params: Record<Fields<K>, string> }) &
  (RequestOf<K> extends undefined ? { body?: never } : { body: RequestOf<K> })
type Arguments<K extends RouteName> =
  RequestOptions extends ArgumentsFor<K> ? [options?: ArgumentsFor<K>] : [options: ArgumentsFor<K>]

type Codec<I, O> = { request: z.ZodMiniType<I>; response: z.ZodMiniType<O>; error: ErrorSpec }
const codecs: { [K in RouteName]: Codec<RequestOf<K>, ResponseOf<K>> } = routes
function failure([code = 'INVALID_REQUEST', message = '请核对请求参数。', status = 400]: ErrorSpec) {
  return Object.assign(Error(message), { status, code })
}
function objectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
// Multiplexed operations retain their original paths. Select by the same
// discriminant on both sides, before any resulting write can run.
function variant(key: RouteName, value: unknown): RouteName {
  if (!objectValue(value)) return key
  switch (key) {
    case 'message':
      return value.incremental === true ? 'send' : key
    case 'files':
      return value.taskDirectory === true ? 'taskDirectory' : key
    case 'channelPreferences':
      return value.action === 'draft' ? (value.value === undefined ? 'draft' : 'saveDraft') : key
    case 'uiRead':
      return Object.hasOwn(value, 'value') ? 'uiWrite' : key
    case 'skills':
      return value.op === 'preview' ? 'skillPreview' : key
    case 'extension':
      return value.op === 'run' ? 'overview' : key
    case 'library':
      return value.op === 'delete'
        ? 'libraryDelete'
        : value.op === 'update'
          ? 'libraryUpdate'
          : value.op === 'inspect'
            ? 'libraryInspect'
            : key
    default:
      return key
  }
}
const byPath = new Map<string, RouteName>()
const byPattern: { name: RouteName; method: string; pattern: RegExp }[] = []
for (const name of Object.keys(routes) as RouteName[]) {
  const { method, path } = routes[name]
  const key = method + path
  if (byPath.has(key)) continue
  byPath.set(key, name)
  if (path.includes(':'))
    byPattern.push({ name, method, pattern: new RegExp(`^${path.replace(/:\w+/g, '[^/]+')}$`) })
}
export function routeName(method: string, pathname: string, input?: unknown) {
  const path = pathname.split('?')[0]
  const exact = byPath.get(method + path)
  const name = exact ?? byPattern.find((it) => it.method === method && it.pattern.test(path))?.name
  return name && variant(name, input)
}
export function parseRequest<K extends RouteName>(name: K, value: unknown): RequestOf<K> {
  const route = codecs[name]
  if ((name === 'message' || name === 'send') && objectValue(value)) {
    if (value.explore != null && Array.isArray(value.libraryIds) && value.libraryIds.length)
      throw failure(['INVALID_CHANNEL', '项目探索不能同时附带资料库。'])
    if (value.explore !== undefined && !exploration.safeParse(value.explore).success)
      throw failure(['INVALID_PROJECT_GRANT', '请为本条消息授权已关联项目。', 403])
  }
  if (
    routes[name].method === 'POST' &&
    name !== 'git' &&
    (routes[name].path === tasks || routes[name].path.startsWith(`${job}/`)) &&
    !taskCommand.safeParse(value).success
  )
    throw failure(requireKey)
  if (name === 'create' && objectValue(value) && !creation().shape.budgets.safeParse(value.budgets).success)
    throw failure(['INVALID_BUDGET', '请核对任务调用次数、Token、时间与费用上限。'])
  try {
    return route.request.parse(value)
  } catch {
    throw failure(route.error)
  }
}
export function parseResponse<K extends RouteName>(name: K, value: unknown): ResponseOf<K> {
  const result = codecs[name].response.safeParse(value)
  if (!result.success)
    throw failure([
      'INVALID_RESPONSE',
      `接口 ${name} 的回执格式不符。请先核对当前状态，系统不会自动重发。`,
      502,
    ])
  return result.data
}

export function validateRequest(method: string, pathname: string, input: unknown) {
  const name = routeName(method, pathname, input)
  if (!name) return // Unknown methods and paths are still rejected by the dispatcher.
  return parseRequest(name, input)
}

// A decoded request cannot be read as a different operation, even on
// multiplexed routes. Only the dispatcher assembles this pair.
export function decodeRequest(method: string, path: string, raw: unknown) {
  const name = routeName(method, path, raw)
  const input = name ? parseRequest(name, raw) : undefined
  function is<K extends RouteName>(value: unknown, keys: readonly K[]): value is RequestOf<K> {
    return input === value && keys.some((key) => name === key)
  }
  function read<K extends RouteName>(...names: K[]): RequestOf<K> {
    if (!is(input, names)) throw failure(['INVALID_REQUEST', '请求与处理器不匹配。'])
    return input
  }
  function check(value: unknown) {
    if (!name) throw failure(['UNKNOWN_ROUTE', '未注册的服务响应。', 500])
    return parseResponse(name, value)
  }
  return { name, input, read, check }
}

function routePath(path: string, params?: Record<string, string>) {
  return path.replace(/:(\w+)/g, (_, key: string) => {
    const part = params?.[key]
    if (
      !part ||
      part === '.' ||
      part === '..' ||
      /[\\/#?]/.test(part) ||
      Array.from(part).some((c) => c.charCodeAt(0) < 32)
    )
      throw failure(['INVALID_PATH', '无效路径参数。'])
    return encodeURIComponent(part)
  })
}

export type Transport = (
  path: string,
  init: RequestOptions & { body?: string; method: 'GET' | 'POST' },
  timeout?: number
) => Promise<unknown>
export class ProtocolClient {
  readonly transport: Transport
  constructor(transport: Transport) {
    this.transport = transport
  }
  async call<K extends Exclude<RouteName, 'libraryUpload'>>(
    name: K,
    ...args: Arguments<K>
  ): Promise<ResponseOf<K>> {
    const options = args[0]
    const { method, path } = routes[name]
    const url = routePath(path, options?.params)
    // The validated document and the bytes sent must be the same even if
    // values have JSON-specific representations (undefined, toJSON etc.).
    const json = options?.body === undefined ? undefined : JSON.stringify(options.body)
    const body = parseRequest(name, json === undefined ? undefined : JSON.parse(json))
    if (routeName(method, url, body) !== name) throw failure(['INVALID_REQUEST', '接口操作与请求不匹配。'])
    const query = new URLSearchParams()
    if (method === 'GET' && objectValue(body))
      for (const [key, value] of Object.entries(body)) {
        if (typeof value !== 'string') throw failure(['INVALID_REQUEST'])
        query.set(key, value)
      }
    const { signal, cache, keepalive, timeout } = options ?? {}
    const data = await this.transport(
      query.size ? `${url}?${query}` : url,
      { method, signal, cache, keepalive, body: method === 'POST' ? json : undefined },
      timeout
    )
    return parseResponse(name, data)
  }
}
