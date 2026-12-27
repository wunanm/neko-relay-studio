import type { TaskStatus } from './index.mts'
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
  requiresSpendCap?: boolean
  acpBinding?: string
  displayName?: string
  modelId: string
  connectionId?: string
  health?: { remaining?: number; status: string; reason?: string; checkedAt?: string }
}
export type Connection = { connectionId: string; configVersion?: string; accountKey?: string }
export type Summary = {
  planVersion?: number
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
export type ToolEvent = {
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
export type MemoryBook = {
  version: number
  notes: { id: string; text: string; at: string; source: string; taskId?: string }[]
  hints?: { id: string; words: string[]; selected: number; total: number }[]
}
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
  executionThread?: string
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
  stage: import('./legacy.mts').TaskStage
  orchestration: {
    teamIds?: string[]
    acpFileMembers?: string[]
    decisionTier?: 'L0' | 'L1' | 'L2'
    verificationTier?: 'V0' | 'V1' | 'V2'
    launch?: { startedAt?: string; reason?: string; autoStart?: boolean }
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
