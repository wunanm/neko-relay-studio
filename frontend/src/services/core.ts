import type { TaskStatus } from '../../../packages/protocol/index.mts'
import { fetchJson } from './api'

export type Snippet = {
  file: string
  start: number
  line: number
  hash: string
  text: string
  reason: string
  dependencies: string[]
}
export type Scan = { visited: number; total: number; items: Snippet[] }
export type Agent = {
  chatDriver?: string | null
  dispatchable?: boolean
  agentId: string
  explicit?: boolean
  metered?: boolean
  priced?: boolean
  canPlan?: boolean
  displayName?: string
  modelId: string
  connectionId?: string
  health?: { remaining?: number; status: string; reason?: string; checkedAt?: string }
}
export type Connection = { connectionId: string; configVersion?: string; accountKey?: string }
export type Summary = {
  id: string
  title: string
  status: string
  updatedAt: string
  workspacePath: string
  teamIds?: string[]
  strategy?: string | null
  author?: string | null
  reviewer?: string | null
}
export type Entry = {
  invocationId: string
  kind?: string
  parentId?: string
  operationId?: string
  agentId: string
  phase: string
  inputTokens: number | null
  cachedInputTokens?: number | null
  cacheReadTokens?: number | null
  sessionRemainder?: { input: number; output: number; turns: number }
  outputTokens: number | null
  estimatedCny: number | null
  billedCny: number | null
  reservedCny?: number | null
  requestId?: string
  receipt?: string
  resolveBy?: string
  providerId: string
  modelId: string
  settlements?: {
    at: string
    reference: string
    source: string
    adjustment?: boolean
    billedMicros?: number
    usage?: { input: number; output: number }
    outcome?: string
  }[]
}
export type GeneratedCase = {
  id: string
  criterion: number
  title: string
  file: string
  kind: 'call' | 'throws' | 'json' | 'contains' | 'excludes' | 'browser'
  input: unknown[]
  expected: unknown
}
export type ProjectScript = {
  key: string
  dir: string
  name: string
  command: string
  hash: string
  hooks: string[]
}
export type LiveChoice = {
  web: string
  api: string
  route: string
  health: string
  webPort: number
  apiPort: number
  build: string[]
  test: string[]
}
type LiveScripts = Omit<LiveChoice, 'web' | 'api' | 'build' | 'test'> & {
  web: ProjectScript
  api?: ProjectScript
  build: ProjectScript[]
  test: ProjectScript[]
}
export type ProjectRun = {
  status: string
  detail?: string
  cleanup?: string
  steps: {
    phase: string
    script?: string
    status: string
    detail?: string
    url?: string
    http?: number
    exitCode?: number
    views?: number
    files?: number
  }[]
}
export type PageShot = {
  requests?: { target: string; method: string; status: number }[]
  caseId: string
  name: string
  width: number
  height: number
  imageId?: string
  status: 'passed' | 'failed' | 'not_run'
  issues: string[]
}
export type ExecutionRevision = {
  kind: 'planning' | 'retry' | 'repair' | 'rollback' | 'proposal'
  reason: string
  planVersion: number
  at: string
  rerun: string[]
  kept: string[]
  feedback?: string
  checkpointRound?: number
  checkpoint?: Record<string, string>
}
export const revisionTitle = (item: ExecutionRevision) =>
  ({
    planning: '修正规划',
    retry: '重试未交付的步骤',
    repair: '局部返工',
    proposal: '续作方案待确认',
    rollback: `已恢复检查点 ${item.checkpointRound}`,
  })[item.kind]
export const revisionCause = (reason: string) =>
  (
    ({
      INVALID_TEST_CASE: '用例格式或范围有误',
      INVALID_FILE_BLOCKS: '文件格式有误',
      OUTPUT_LIMIT: '输出被截断',
      TOOL_LIMIT: '工具轮次已用完',
      BUDGET_EXCEEDED: '剩余预算不足',
      VISUAL_CASE_REQUIRED: '缺少页面验收场景',
      submission: '提交内容无效',
      project_scripts: '项目脚本未通过',
      build: '构建未通过',
      syntax: '语法错误',
      review: '审查退回',
      node_test: '测试失败',
      browser_test: '页面验收失败',
      visual: '视觉对比退回',
    }) as Record<string, string>
  )[reason] ??
  reasons[reason] ??
  reason
export type PlanChange = {
  automatic?: boolean
  rebuildPlan?: boolean
  reviewOnly?: boolean
  reviewers?: string[]
  changed: string[]
  kept: string[]
  rerun: string[]
  reason: string
  replace?: string
  strategy?: string
  limit?: string
  renewal?: { maxCalls: number; maxWallMs: number; resetClock: boolean }
  from?: string
  to?: string
  feedback?: string
}
export type RunOrigin = 'measured' | 'simulation' | 'mixed' | 'legacy'
export type OutcomeMetric =
  | 'reworks'
  | 'elapsedMs'
  | 'approvals'
  | 'adjustments'
  | 'tokens'
  | 'billedMicros'
  | 'savedBytes'
type Routing = {
  execution: 'native' | 'snapshot' | 'text' | 'unstarted'
  strategy: string
  mode: string
  preference: string
  members: number
}
export type PeerStats = {
  count: number
  completed: number
  passed: number
  verified: number
} & Record<OutcomeMetric, { n: number; value: number | null }>
export type ComparisonReport = {
  enabled: boolean
  current:
    | (Routing &
        Record<OutcomeMetric, number | null> & {
          origin: RunOrigin
          eligible: boolean
          type: string
          level: string
          check: string
          completed: boolean
          first: boolean | null
          calls: number
          paid: number
          billed: number
          measured: number
          cached: number | null
          cacheInput: number | null
          cacheCalls: number
          promptBytes: number | null
        })
    | null
  baseline: PeerStats
  groups: (Routing & PeerStats)[]
}
type ExperienceStats = {
  bayes?: { versions: number }
  origin?: RunOrigin
  duty?: string
  items?: number
  firstItems?: number
  tokenTasks?: number
  costTasks?: number
  agentId: string
  tasks: number
  samples: number
  first: number
  reworks: number
  medianMs: number | null
  medianTokens: number | null
}
export type Lesson = {
  id: string
  code: string
  text: string
  failures: number
  tasks: number
}
export type Experience = {
  strategy?: 'bayes' | 'offline'
  networks?: {
    agentId: string
    origin: RunOrigin
    modelId: string
    modelVersion?: string
    configVersion: string | number
    status: 'collecting' | 'oneClass' | 'active' | 'shadow'
    minimum: number
    tasks: number
    training?: number
    testing?: number
    pretrained?: number
    personal?: number
    goals?: number
    hidden: number
    parameters?: number
    baseline?: number
    loss?: number
    blended?: number
  }[]
  lessons?: (Lesson & {
    status: 'active' | 'watching' | 'resting' | 'muted'
    origin: RunOrigin
    taskType: string
    duty: string
    kind: string
    repaired: number
    used: number
    first: number
    baseline: number
    baseFirst: number
    title: string
    recent: { id: string; title: string }[]
  })[]
  enabled: boolean
  revision: number
  policyVersion: string
  minTasks: number
  profiles: (ExperienceStats & {
    providerId: string
    modelId: string
    modelVersion: string | null
    configVersion: string | number
    role: string
    taskType: string
    difficulty: string
    assisted: number
    failed: number
    infrastructure: number
    cancelled: number
    unverified: number
    medianMicros: number | null
    recent: {
      taskId: string
      title: string
      planVersion: number
      nodeId: string
      attemptId: string
      at: string
      outcome: string
      source: string
      rework: boolean
      evidenceId?: string
    }[]
  })[]
}
export type ExperienceAction = 'enable' | 'disable' | 'rebuild' | 'reset' | 'mute' | 'unmute'
export type Decision = {
  invocationId?: string
  kind: string
  nodeId?: string
  agentId?: string
  reasons?: string[]
  kept?: string[]
  actor?: string
  phase?: string
  cause?: string
  resumedAt?: string
  planVersion?: number
  policyVersion?: string
  preference?: string
  excluded?: { agentId: string; reason: string }[]
  candidates?: (ExperienceStats & {
    network?: { training: number; testing: number; probability: number; prior: number }
    score: number
    historySource: string
    effective: Record<string, number>
    scores: Record<string, number>
    economySource?: 'access' | 'token' | 'cost' | 'neutral'
    reference?: number
    unit?: string
    medianMicros?: number | null
    speedSource: string
    capabilitySource: string
    checkedAt?: string
    lastEvidenceAt?: string
  })[]
}
type ToolEvent = {
  name: string
  line?: number
  end?: number
  path?: string
  status?: string
  detail?: string
  matches?: number
  bytes?: number
  submitted?: boolean
}
export function toolTitle(tool: ToolEvent) {
  const name =
    (
      {
        read: '读取',
        search: '搜索',
        write: '写入草稿',
        replace: '替换',
        build: '试构建',
        finish: '提交草稿',
      } as Record<string, string>
    )[tool.name] ?? tool.name
  return [
    name,
    tool.path,
    tool.line && `第 ${tool.line}–${tool.end} 行`,
    tool.status === 'repeated' && '已读范围',
    tool.matches != null && `${tool.matches} 处匹配`,
    tool.bytes != null && `${tool.bytes} B`,
    tool.status === 'unmatched'
      ? '未找到唯一匹配'
      : tool.status === 'passed'
        ? '通过'
        : tool.status === 'failed'
          ? '未通过'
          : null,
    tool.submitted && tool.name !== 'finish' && '已提交',
  ]
    .filter(Boolean)
    .join(' · ')
}

export type MemoryBook = {
  version: number
  notes: { id: string; text: string; at: string; source: string; taskId?: string }[]
  hints?: { id: string; words: string[]; selected: number; total: number }[]
}
export const learningChanges = new EventTarget()
export type Recall = {
  status: 'ready' | 'paused' | 'stale' | 'unavailable'
  indexed?: number
  reused?: number
  matches: { id: string; similarity: number; relevance?: number }[]
}
export type TerminalRow = {
  seq: number
  at: string
  channel: 'stream' | 'message' | 'command' | 'stdout' | 'exit' | 'tool' | 'limit'
  text: string
}
export type TerminalPacket = {
  taskId: string
  nodeId: string
  invocationId: string
  agentId: string
  workspaceId: string
  row: TerminalRow
}
type EnvironmentStatus = 'ready' | 'warning' | 'blocked'
export type EnvironmentReport = {
  adapter: { mode: 'snapshot' | 'live' | 'functions' | 'pytest' | 'go-test' | 'cargo-test' | 'joint' }
  checkedAt: string
  status: EnvironmentStatus
  checks: {
    area: 'runtime' | 'dependencies' | 'commands'
    code: string
    status: EnvironmentStatus
    label: string
    detail: string
    fix?: string
  }[]
}

type TestTarget = {
  id: 'go' | 'rust' | 'python' | 'node'
  root: string
  version: string
  files: string[]
  vendor?: boolean
  cargo?: string
  tests?: string[]
}
type TargetResult = {
  status: string
  detail?: string
  discovered?: number
  passed?: number
  failures?: number
  skipped?: number
  xfailed?: number
}
export type Task = {
  channelSeats?: {
    id: string
    name?: string
    modelLabel?: string
    agentId: string
    modelId?: string
    driverId?: string
    reasoningEffort?: string
  }[]
  collaborationRecords?: string[][]
  replan?: PlanChange
  workspaceError?: string
  writebackIssue?: string
  id: string
  title: string
  command: string
  workspacePath: string
  updatedAt: string
  createdAt: string
  stage: import('../types/relay').TaskStage
  orchestration: {
    teamIds?: string[]
    status: TaskStatus
    planVersion: number
    planHash: string
    subjectHash?: string
    revisionHistory?: ExecutionRevision[]
    replans?: (PlanChange & {
      fromVersion: number
      previousPlan?: { nodes: { id: string; goal: string; writeScope: string[] }[] }
      previous?: Record<string, string>
    })[]
    blockedReason?: string
    failureReason?: string
    syntaxIssue?: string
    repairs?: {
      round: number
      reason:
        | 'submission'
        | 'syntax'
        | 'review'
        | 'node_test'
        | 'browser_test'
        | 'visual'
        | 'build'
        | 'project_scripts'
      nodeIds: string[]
      reused?: string[]
      feedback: string
    }[]
    policy: {
      automation?: { maxReworks: number; visualReserve?: number; autoDeliver: boolean }
      budgets: {
        maxIntegrationTokens?: number
        maxCost?: { amount: number }
        maxCalls: number
        maxWallMs: number
      }
    }
    plan?: {
      strategy: string
      nodes: {
        id: string
        role?: string
        slot?: number
        duty?: string
        goal: string
        writeScope: string[]
        dependsOn: string[]
        selection?: { pinned?: string }
      }[]
    }
    selection: { candidates: string[] | null }
    nodeStates: Record<string, { status: string }>
    assignments?: Record<string, string>
    standby?: Record<string, string[]>
    handoffs?: Record<
      string,
      {
        from: string
        to: string
        reason: string
        at: string
        invocationId?: string
        reasons: string[]
        selection?: Decision
      }
    >
    checkpoint?: {
      phase: string
      cause: 'offline' | 'network' | 'busy' | 'restart' | 'confirmed'
      at: string
    }
    decisions?: Decision[]
    memory?: MemoryBook
    context?: {
      refs: { file: string; line: number; text: string; full?: boolean }[]
      attachments: string[]
      receipts: unknown[]
      library: string
    }
    operations?: {
      id: string
      kind: 'tool' | 'subtask'
      requestId: string
      parentId: string
      nodeId: string
      parentNode: string
      agentId: string
      goal: string
      status: string
      reason?: string
      text?: string
      ms?: number
      index?: number
      fileDraft?: { file: string; before: string; content: string; digest: string }
    }[]
    reviewBatches?: { id: string; files: string[]; bytes: number; changes: number }[]
    planning?: {
      discovery?: {
        visited: number
        total: number
        matched: string[]
        excluded: string[]
        receipt: { baselineHash: string }
      }
      batchReview?: { paths: number; kib: number }
      subtasks?: { members: string[]; max: number; parallel: number; depth: number; fileDrafts?: boolean }
      checks?: { agentId: string; ok: boolean; recheck?: string; reason?: string }[]
      native?: boolean
      mcp?: {
        name: string
        tool: string
        hash: string
        args: Record<string, unknown>
        queries?: Record<string, unknown>[]
        until?: number
      }
      visual?: boolean
      visualAgent?: string
      engineering?: boolean
      team?: { mode: string; size: number; parallelism: number; members: string[]; alternates: string[] }
      generateTests?: boolean
      why?: string
      acceptance?: string[]
      repair?: string
      files: string[]
      references: string[]
      test?: string
    }
    events?: {
      id: string
      seq: number
      at: string
      actor: string
      kind: string
      planVersion: number
      payload: { status: string }
    }[]
    invocations: {
      id: string
      imageCount?: number
      validationError?: string
      retryReason?: string
      origin?: RunOrigin
      tool?: ToolEvent
      kind: string
      agentId: string
      nodeId: string
      status: string
      reason?: string
      startedAt?: string
      integrationBudget?: {
        used: number
        limit?: number
        status: 'normal' | 'unknown' | 'warning' | 'exhausted' | 'high'
      }
      terminal?: TerminalRow[]
      receiptSource?: 'codex_thread_read'
      native?: { id: string; checkpointId?: string; mode?: string; revision?: number; resumed?: boolean }
      activity?: { kind: string; status: string; at: string; file?: string; count?: number }[]
      endedAt?: string
      quotaRemaining?: number
      quota?: { remaining?: number }
      modelId?: string
      effort?: string
      displayName?: string
      planVersion?: number
      publicSummary?: string
      skills?: string[]
      attemptId: string
      providerCallState?: string
      requestId?: string
      repairRound?: number
      usage?: { input?: number; output?: number; cached?: number }
    }[]
    grants: { id: string; expiresAt: string; revokedAt?: string; scope: { providerId: string } }[]
    reviews?: {
      unproven?: boolean
      objection?: string
      probe?: { status: string; actual?: string }
      invocationId: string
      passed: boolean
      reason?: string
      quote?: string
      reading?: string
      conflictingReading?: string | null
      previousResolved?: boolean | null
    }[]
    documents?: Record<string, string | null>
    winner?: string
    workspaces?: Record<string, { files: Record<string, string>; turns: number }>
    buildResult?: {
      targets?: TargetResult[]
      compiler?: string
      modules?: number
      status: string
      external?: string[]
      warnings?: string[]
      detail?: string
      failure?: { summary: string }
      outputs?: { name: string; bytes: number; sha256: string }[]
    }
    environment?: EnvironmentReport
    projectRun?: ProjectRun
    mergePending?: {
      id: string
      files: {
        file: string
        conflicts: {
          id: string
          start: number
          end: number
          before: string | null
          options: { nodeId: string; text: string | null }[]
        }[]
      }[]
    }
    mergeDecisions?: { nodeId: string; id: string; file: string; planVersion: number }[]
    integration?: {
      file: string
      writers: string[]
      status: 'merged' | 'integrated' | 'resolved' | 'delegated' | 'conflict'
      manual: number
      conflicts: number
    }[]
    project?: {
      writebackSource?: Record<string, string | null>
      reviewedExtras?: { path: string; kind: 'dependency' | 'test' | 'other'; hash: string; value: string }[]
      projectTests?: { id: 'go' | 'rust' | 'mixed'; targets: TestTarget[] }
      python?: boolean
      pytest?: { version: string; wheels: { name: string }[] }
      adapter?: { version: number; id: string; mode: string }
      directoryOps?: { from: string; to: string; files: string[]; dirs: string[] }[]
      fileOps?: { kind: 'delete' | 'rename'; from: string; to?: string; owner: string; resolver?: string }[]
      shared?: { file: string; writers: string[]; resolver?: string }[]
      live?: LiveScripts
      engineering?: boolean
      files: string[]
      references: string[]
      test?: string
      source?: Record<string, string>
      suite?: { cases: GeneratedCase[]; complete: boolean; companions?: string[]; source: string }
    }
    testResult?: TargetResult & {
      targets?: TargetResult[]
      coveragePending?: string[]
      visual?: { invocationId?: string; desktop?: string; mobile?: string; status: string }
      cases?: { id: string; status: string }[]
    }
    outputs?: Record<string, { files?: Record<string, string | null>; text?: string }>
    attempts: {
      id: string
      lesson?: Lesson
      startedAt?: string
      endedAt?: string
      agentId: string
      displayName?: string
      planVersion: number
      repairRound?: number
      files?: Record<string, string | null>
      nodeId: string
      status: string
      observations?: { file: string; status: string; planVersion: number; evidenceId: string }[]
      review?: { passed: boolean }
      checks?: { file: string; passed: boolean }[]
    }[]
    reservations?: { status: string; invocationId: string; unit?: string }[]
    cancellation?: { unresolvedInvocationIds: string[] }
    workflow?: string
    acceptance?: { id: string; status: string }[]
    evidence: {
      id: string
      kind?: string
      adapter?: { version: number; id: string; mode: string }
      visual?: {
        caseId: string
        agentId: string
        status: string
        target?: string
        desktop?: string
        mobile?: string
        invocationId?: string
      }
      steps?: ProjectRun['steps']
      screenshots?: PageShot[]
      status: string
      validity: string
      gateId?: string
      tests?: number
      detail?: string
      exitCode?: number
      checks?: { file: string; passed: boolean }[]
    }[]
  }
}

const base = '/api/orchestration/'
export const core = {
  environment: (workspacePath: string, planning: Record<string, unknown>) =>
    fetchJson<EnvironmentReport>(
      `${base}project/environment`,
      { method: 'POST', body: JSON.stringify({ workspacePath, planning }) },
      45000
    ),
  taskEnvironment: (id: string) =>
    fetchJson<EnvironmentReport>(`${base}tasks/${encodeURIComponent(id)}/environment`, undefined, 45000),
  compare: (id: string) => fetchJson<ComparisonReport>(`${base}tasks/${encodeURIComponent(id)}/comparison`),
  memory: (body: {
    workspacePath: string
    action: 'list' | 'save' | 'forget'
    version?: number
    id?: string
    text?: string
    taskId?: string
  }) => fetchJson<MemoryBook>(`${base}memory`, { method: 'POST', body: JSON.stringify(body) }),
  recall: (workspacePath: string, version: number, query: string) =>
    fetchJson<Recall>(
      `${base}memory/search`,
      { method: 'POST', body: JSON.stringify({ workspacePath, version, query }) },
      120000
    ),
  explore: (workspacePath: string, query: string) =>
    fetchJson<Scan>(
      `${base}context`,
      { method: 'POST', body: JSON.stringify({ workspacePath, query }) },
      30000
    ),
  experience: (body?: {
    action: ExperienceAction
    expectedRevision: number
    confirmed?: boolean
    lessonId?: string
  }) =>
    fetchJson<Experience>(
      `${base}experience`,
      body ? { method: 'POST', body: JSON.stringify(body) } : undefined
    ),
  registry: (refresh = false) =>
    fetchJson<{
      features?: { coreOnly?: boolean; subtasks?: boolean; dynamicMcp?: boolean }
      agents: Agent[]
    }>(base + (refresh ? 'registry' : 'registry/cached'), undefined, refresh ? 35000 : undefined),
  connections: () => fetchJson<{ connections: Connection[] }>(`${base}connections`),
  stopAll: () =>
    fetchJson<{ pendingWrites: string[]; stopped: { id: string; status: string }[] }>(`${base}stop-all`, {
      method: 'POST',
      body: JSON.stringify({ confirmed: true }),
    }),
  searchText: (query: string) =>
    fetchJson<{ ids: string[]; matches: { id: string; source: string; snippet: string }[] }>(
      `${base}search`,
      { method: 'POST', body: JSON.stringify({ query }) }
    ),
  history: () => fetchJson<{ tasks: Summary[] }>(`${base}tasks`),
  task: (id: string) => fetchJson<{ task: Task }>(`${base}tasks/${encodeURIComponent(id)}`),
  screenshot: (id: string, imageId: string) =>
    fetchJson<{ image: string }>(
      `${base}tasks/${encodeURIComponent(id)}/screenshots/${encodeURIComponent(imageId)}`
    ),
  terminalHistory: (id: string, call: string, before?: number) =>
    fetchJson<{
      invocationId: string
      rows: TerminalRow[]
      older: boolean
      missing: boolean
      archived: boolean
      degraded: boolean
    }>(
      base +
        'tasks/' +
        encodeURIComponent(id) +
        '/terminal/' +
        encodeURIComponent(call) +
        (before ? `/${before}` : '')
    ),
  ledger: (id: string) => fetchJson<{ ledger: Entry[] }>(`${base}tasks/${encodeURIComponent(id)}/ledger`),
  post: (route: string, input: object, key: string) =>
    fetchJson<{ task: Task }>(
      `${base}tasks${route}`,
      { method: 'POST', body: JSON.stringify({ ...input, idempotencyKey: key }) },
      120000
    ),
}

export function workQueue(s: Task['orchestration']) {
  const nodes = s.plan?.nodes ?? []
  const pending = nodes.filter((n) => s.nodeStates[n.id]?.status === 'pending')
  const waiting = pending.filter((n) =>
    n.dependsOn.some((id) => !['succeeded', 'skipped'].includes(s.nodeStates[id]?.status))
  )
  const ready = pending.filter((n) => !waiting.includes(n))
  const running = nodes.filter((n) => s.nodeStates[n.id]?.status === 'running').length
  const slots = Math.max(0, (s.planning?.team?.parallelism ?? 4) - running)
  return { waiting, next: ready.slice(0, slots), queued: ready.slice(slots) }
}

export function stepTitle(id: string) {
  if (/^work\d+$/.test(id)) return `步骤 ${id.slice(4)}`
  return (
    (
      {
        'visual-check': '视觉对比',
        planning: '规划',
        respond: '执行',
        review: '审查',
        contract: '接口设计',
        left: '分工 A',
        right: '分工 B',
        implement: '实现',
        first: '初稿',
        second: '接力',
        develop: '开发',
        author: '撰写',
      } as Record<string, string>
    )[id] ?? id
  )
}

export const strategies = {
  single: ['单人开发', '一人完成指定文件'],
  relay: ['纵向接力', '第二位接手并完善初稿'],
  parallel_split: ['并行分工', '两人同时修改不同文件'],
  race: ['横向赛马', '独立实现同一目标，择优采纳'],
  hybrid: ['先设计再并行', '先约定接口，再分头实现'],
  review_loop: ['开发与审查', '独立审查，允许返工一次'],
} as const
export type Strategy = keyof typeof strategies
export const strategyName = (id: string) =>
  id === 'team' ? '团队分工' : id === 'smart' ? '智能编排' : (strategies[id as Strategy]?.[0] ?? id)
export function presentFiles(files: Record<string, string | null> = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(files).filter((p): p is [string, string] => p[1] !== null))
}

export const statusText: Record<string, string> = {
  awaiting_selection: '待选方案',
  awaiting_test: '待运行测试',
  testing: '测试中',
  reconnecting: '等待恢复',
  planning: '规划中',
  awaiting_approval: '待确认计划',
  queued: '排队中',
  running: '执行中',
  verifying: '验收中',
  awaiting_merge_approval: '待确认交付',
  completed: '已完成',
  failed: '失败',
  blocked: '已阻塞',
  rejected: '已结束，未采纳',
  received: '已收到',
  awaiting_human: '待人工核对',
  needs_revision: '待修改',
  paused: '已暂停',
  cancelling: '取消中',
  cancelled: '已取消',
  pending: '待执行',
  succeeded: '已完成',
  assigned: '已分配',
  passed: '通过',
  not_run: '未运行',
  skipped: '已跳过',
}
export const reasons: Record<string, string> = {
  INVALID_TOOL: '工具请求格式错误，请核对操作和文件内容。',
  TOOL_SCOPE: '所读文件不在本步骤的快照内，请将依赖加入只读参考。',
  BUILD_ENTRY_REQUIRED: '自主工程需要至少一个 JS、TS、JSX、TSX 或 CSS 入口。',
  BUILD_UNAVAILABLE: '本机构建工具不可用，请检查安装。',
  PROJECT_INCOMPLETE: '项目脚本或环境未就绪，请查看本轮运行记录。',
  PROJECT_CONSENT: '请在 Neko 桌面主窗口确认项目脚本。',
  WRITEBACK_PENDING: '正在恢复上次写回。请先核对项目和未完成的写回记录。',
  WRITEBACK_CONFLICT: '文件与写回记录有出入，已暂停以保留现场。',
  INVALID_DIRECTORY_OPERATION: '请核对目录清单和新路径，排除链接、受保护文件和重叠路径。',
  INVALID_FILE_OPERATION: '请核对删除和重命名的路径、执行人和集成人。',
  FILE_OPERATION_CONSENT: '请在桌面端核对删除和重命名范围。',
  FILE_OPERATION_CONFLICT: '源文件不存在或目标已被占用。请检查工作目录。',
  FILE_OPERATION_INCOMPLETE: '成员未完成获准的文件操作。',
  MERGE_CONFLICT: '同一位置有不同改动，请在桌面端逐段裁决。原文件保持不变。',
  MERGE_UNRESOLVED: '集成结果仍有未解决的冲突，已停止交付。',
  MERGE_INPUT_MISSING: '共享文件的上游成果不完整，已暂停合并。',
  TEAM_UNAVAILABLE: '可用人数或职责匹配不足，请检查成员额度、候选范围或指定的职责。',
  TEAM_SIZE: '计划没有满足指定人数，请调整人数或明确每个人的工作。',
  TEAM_ROLE_CONFLICT: '分工与指定职责冲突，请核对交付人和审查人。',
  INVALID_DEPENDENCY: '前置步骤无法连接到交付，请明确步骤间的依赖。',
  NO_PLANNER: '未找到可规划的正式成员，请检查登录、额度与图片支持。',
  NETWORK_UNAVAILABLE: '连接仍不可用，进度已保存。',
  ORCHESTRATION_CONFLICT: '任务记录与已确认计划不一致，请刷新核对。',
  RESOURCE_CHECK_FAILED: '暂时无法核实成员状态。',
  PLANNING_FAILED: '规划调用失败，尚未开始执行。',
  INVALID_PLAN: '规划内容不符合要求。',
  INVALID_PLAN_JSON: '规划回复格式有误。',
  UNEXPECTED_PLAN_FIELDS: '规划字段不符合规范。',
  INVALID_PLAN_FIELD: '计划字段无效。',
  INVALID_STEP_COUNT: '步骤数量与所选工作流不符。',
  INVALID_TEST_CASE: '生成的测试输入、期望值或文件范围有误，请检查需求中的接口约定。',
  INVALID_CRITERION: '计划缺少有效的验收条件。',
  PROJECT_REQUIRED: '计划与指定的项目文件不符。',
  NEED_DISTINCT_AGENTS: '此分工需要两位不同的可用成员，可调整候选范围后重新规划。',
  TOOL_LIMIT: '本步骤的工具调用已用完，请改为直接交付文件。',
  INVALID_FILE_BLOCKS: '成员没有交付可解析的文件，请缩小单次交付范围。',
  WRITE_OUT_OF_SCOPE: '交付路径和计划不符，未写入项目。',
  INVALID_SYNTAX: '候选文件语法检查失败。',
  INVALID_PYTEST: '请选择纯 Python 业务模块，保留原有测试、配置与依赖。',
  PYTHON_UNAVAILABLE: '请检查宿主 Python 解释器、原生工作区和 .py 文件范围。',
  PYTHON_OPT_IN_REQUIRED: '请先选择 Python 验收方式。',
  UNSUPPORTED_ADAPTER: '当前只支持 Node.js 和 Python 验收。',
  INVALID_ADAPTER: '项目验收方式与当前计划不符。',
  PYTHON_EXECUTION_FAILED: 'Python 进程未正常返回，请检查解释器和项目代码。',
  INCOMPLETE_ACCEPTANCE: '验收回执不完整，已停止交付。',
  NO_VALID_CANDIDATE: '没有通过检查的候选。',
  'CHECK_FAILED:node_test': '本地测试未通过，未写入项目。',
  UNKNOWN_RESOURCE_BLOCKED: '授权或额度无法核实，请检查账户与授权期限。',
  REPLAN_LIMIT: '这个任务已调整两次，当前成果已保留。',
  AGENT_FAILED: '成员未能完成这一步。',
  REWORK_LIMIT: '已达到返工上限，保留当前候选供检查，未写入项目。',
  VISUAL_INCOMPLETE: '缺少完整的视觉结论，请重新核对目标和实测图。未写入项目。',
  VISUAL_CASE_REQUIRED: '计划缺少目标页面的浏览器场景，请明确页面与操作后重新规划。',
  VISUAL_INPUT_MISSING: '无法读取目标图或实测截图。',
  TEST_INCOMPLETE: '验收未完整运行，请检查测试记录。未写入项目。',
  WORKSPACE_CHANGED: '项目文件在执行期间发生变化。自动交付已停止，请核对最新文件。',
  DELIVERY_FAILED: '自动写入未完成，请检查项目目录与文件权限。',
  DAILY_CALL_LIMIT: '今日或成员调用次数已达上限，请在分工与成本中核对。',
  DAILY_COST_LIMIT: '今日或成员费用预留超过上限。',
  DAILY_COST_UNKNOWN: '当前或此前调用缺少可核定的价格，无法安全预留每日费用。',
  BUDGET_EXCEEDED:
    '本任务预算不足。请核对调用次数、时限、Token 和资源账本中的费用预留。支持续作时，可在本任务中确认修订计划。',
  PINNED_MEMBER_UNAVAILABLE: '指定成员当前不可用。',
  NO_ELIGIBLE_MEMBER: '没有符合要求的成员。',
  NEKO_WEEKLY_LIMIT: 'Gemini 周额度已用完',
  NEKO_HOURLY_LIMIT: 'Gemini 五小时额度已用完',
  NEKO_QUOTA_UNKNOWN: '暂时无法确认 Gemini 额度',
  NEKO_QUOTA_EXHAUSTED: 'Gemini 额度已用完',
  NEKO_MODEL_UNAVAILABLE: '当前账号未提供该型号',
  NEKO_MISSING: '未检测到 agy，请先安装 Antigravity CLI',
  NEKO_LOGIN_REQUIRED: '请先登录 Antigravity CLI',
  QUOTA_EXHAUSTED: 'Codex 额度已用完，请等待重置。',
  CHATGPT_LOGIN_REQUIRED: '请先在 Codex CLI 登录 ChatGPT。',
  SCOPE_REVIEW: '成员修改了职责外文件，请核对原始检查点。',
  CLI_NOT_READY: '请核对 CLI 路径、模型和登录状态。',
  CLI_FEATURE_MISSING: '当前 CLI 缺少隔离运行或结构化输出选项，已禁用。',
  CLI_MODEL_UNAVAILABLE: '当前客户端的本地目录缺少指定型号，请核对配置后重试。',
  CLI_LOGIN_REQUIRED: '未确认此服务的登录状态，请在对应客户端登录。',
  CLI_INTERRUPTED: '本机 CLI 中断，请核对原调用和费用。',
  CLI_INVALID_RESULT: '未获得可核对的 CLI 结果，已暂停。',
  CLI_UNCONFIRMED: 'CLI 未确认执行结果，请核对原调用。',
  CODEX_NOT_READY: '无法连接本机 Codex CLI，请检查安装和登录状态。',
  AGY_NO_RESULT: '猫猫进程未返回最终回执，请核对执行状态。',
  AGY_PROCESS_EXIT: '猫猫进程异常退出，请核对已保存的工作。',
  AGY_INVALID_RESULT: '猫猫的最终回执缺少有效答复，请核对工作区与会话。',
  AGY_INTERRUPTED: '猫猫执行或事件流中断，请核对会话进度。',
  AGY_UNCONFIRMED: '猫猫本轮结果未确认，请先核对调用状态。',
  MCP_CALL_FAILED: 'MCP 调用未成功，已停止重放。请核对本机工具记录和授权。',
  NATIVE_SESSION_BUSY: '原会话仍有其他写入者，已暂停。请等相关任务结束后再续接。',
  NATIVE_TOOL_LIMIT: '工具请求已达本步骤上限，请检查工作区结果和剩余预算。',
  RECEIPT_CONFIRMED: '旧调用已核对。可以继续未完成的步骤。',
  EXTERNAL_OUTCOME_UNKNOWN: '连接中断，调用结果仍需核对。系统不会自动重发。',
  REVIEW_UNPROVEN: '反例未能证实问题，已保留原稿，未自动返工。',
  INVALID_REVIEW: '审查回复缺少有效结论。',
  OUTPUT_LIMIT: '输出达到上限，请缩小需求范围。',
  INVALID_MODEL_OUTPUT: '模型没有返回有效文本。',
}

const customNames = new Map<string, string>()
export function registerNames(members: { agentId: string; displayName?: string }[]) {
  for (const a of members)
    if (a.agentId.startsWith('api-') && a.displayName) customNames.set(a.agentId, a.displayName)
}

import { catSeat, friendlyModelName } from './models'
export const nameOf = (id: string) =>
  id.startsWith('neko:claude-')
    ? '小克'
    : catSeat(id) !== id
      ? friendlyModelName(id)
          .replace('哈基米 · ', '')
          .replace(/ · 中$/, '')
      : (customNames.get(id) ??
        (
          {
            dsh: '大肥鱼',
            codex: 'Codex',
            'local-text': '本机模型',
            'neko:gemini-4-carbon-medium': '碳猫猫',
            'neko:gemini-4-neon-medium': '氖猫猫',
            'neko:gemini-4-hydrogen-medium': '氢猫猫',
          } as Record<string, string>
        )[id] ??
        id)
export const coreLabel = (s: string) => statusText[s] ?? s

export function taskSummary({ id, title, workspacePath, updatedAt, orchestration }: Task): Summary {
  const nodes = orchestration.plan?.nodes
  return {
    id,
    title,
    workspacePath,
    updatedAt,
    status: orchestration.status,
    teamIds: orchestration.teamIds,
    strategy: orchestration.planning
      ? 'smart'
      : orchestration.project
        ? orchestration.plan?.strategy
        : undefined,
    author:
      orchestration.handoffs?.[nodes?.[0]?.id ?? '']?.to ??
      orchestration.assignments?.[nodes?.[0]?.id ?? ''] ??
      nodes?.[0]?.selection?.pinned ??
      (orchestration.planning ? undefined : orchestration.selection.candidates?.[0]),
    reviewer:
      nodes?.at(-1) !== nodes?.[0]
        ? (orchestration.handoffs?.[nodes?.at(-1)?.id ?? '']?.to ??
          orchestration.assignments?.[nodes?.at(-1)?.id ?? ''] ??
          nodes?.at(-1)?.selection?.pinned)
        : undefined,
  }
}
