export type AuxiliaryOperation = {
  id: string
  kind: string
  parentId: string
  requestId: string
  agentId: string
  nodeId: string
  parentNode: string
  key: string
  startedAt: string
  deadline: number
  status: string
  goal?: string
  reason?: string
  text?: string
  fileDraft?: object
  [key: string]: unknown
}
export type TerminalEntry = { seq: number; channel: string; text: string; at: string }
export interface FlightProgress {
  account?: import('./orchestration/drivers/runtime.mts').AccountBinding
  requestId?: string
  lookup?: object
  session: NonNullable<RecordedCall['native']>
  activity?: RecordedCall['activity']
  degraded?: boolean
  usage?: TokenCount
  context?: object
  preview?: string
}
export type TurnResult = import('./orchestration/native.mts').NativeStepResult & {
  targetChecks?: import('./orchestration/targetedChecks.mjs').TargetCheck[]
  toolEvent?: RecordedCall['tool']
  proposal?: Pick<NonNullable<JobState['scopeDrafts']>[string], 'changes' | 'files' | 'baselineHash'>
}

import type { DatabaseSync } from 'node:sqlite'
import type { Driver } from './orchestration/drivers/runtime.mts'
export type SpendCap = {
  source: string
  verificationMethod: string
  verifiedAt: string
  enforcement: string
  capId: string
  currency: string
  amount: number
  expiresAt: string
}
export type ResourceGrant = {
  id: string
  scope: {
    connection: { connectionId?: string; accountKey?: string | null; configVersion?: string | number }
    providerId: string
    resourceKeys: string[]
  }
  limits: { maxTokens?: number; maxCalls?: number; maxWallMs?: number }
  revokedAt?: string
  expiresAt: string
  kind: string
  reason?: string
  approvedAt?: string
  approvedBy?: string
  providerSpendCap?: SpendCap | null
}
export type BillingResources = {
  releaseUnused?: (db: SqlStore, taskId: string, id: string) => boolean
  accounts?: object[]
  direct?: object
  allowedKinds?: string[]
  verifyGrant?: (
    db: DatabaseSync,
    scope: ResourceGrant['scope'],
    kind: string,
    id: string | undefined,
    budgets: RuntimePolicy['budgets']
  ) => { authorized: boolean; providerSpendCap?: SpendCap } | undefined
}
export type SqlStore = DatabaseSync
export type StoreHandle = ReturnType<typeof import('./orchestration/apiStore.mts').createApiStore>
export type FixtureRequest = Awaited<
  ReturnType<typeof import('./orchestration/fixture.mts').fixture>
>['request']

export interface StepSpec {
  id: string
  role: string
  goal?: string
  duty?: string
  dependsOn: string[]
  writeScope: string[]
  difficulty?: string
  slot?: number
  member?: string
  selection?: { pinned?: string; preferred?: string[]; candidates?: string[] }
  acceptanceIds?: string[]
  auxiliary?: { kind: string; agentId: string; prompt: string; tool?: RecordedCall['tool'] }
  reviewTargets?: string[]
  independenceRequired?: boolean
  competition?: { policy: string; group: string }
  capabilities?: string[]
  capabilitiesAnyOf?: string[]
  cases?: object[]
  deliverables?: string[]
  detail?: string
  failure?: string
  status?: string
}
export interface TokenCount {
  input: number
  output: number
  cached?: number
  thinking?: number
  reportedTotal?: number
  cachedInput?: number
  cacheRead?: number
}
export type ScopeChange = {
  path: string
  type: string
  bytes: number
  hash?: string
  renamePeer?: string
  review: string
  outside?: boolean
}
export interface RecordedCall {
  externalBilling?: boolean
  contextBytesSaved?: number
  promptBytes?: number
  resultHash?: string
  resourceReservationIds?: string[]
  skills?: string[]
  imageCount?: number
  id: string
  nodeId: string
  kind: string
  parentId?: string
  agentId: string
  modelId: string
  providerId: string
  planVersion: number
  attemptId: string
  status: string
  reason?: string
  usage?: TokenCount
  billedMicros?: number
  startedAt?: string
  endedAt?: string
  providerCallState?: string
  providerCallStartedAt?: string
  effectivePermissions: { exec: string; maxRuntimeMs: number; [field: string]: unknown }
  connection: { connectionId?: string; accountKey?: string | null; configVersion?: string | number }
  requestId?: string
  targetHash?: string
  validationError?: string
  retryReason?: string
  grantIds: string[]
  reservedAt?: string
  flightRevision?: number
  terminal?: TerminalEntry[]
  profile?: object
  quote?: {
    inputLimit: number
    outputLimit: number
    reservedMicros: number
    rates: { input: number; output: number }
  }
  native?: {
    id: string
    revision: number
    key: string
    threadId?: string
    mode?: string
    scopeReview?: ScopeChange[]
    outsideCount?: number
    accountKey?: string
    totals?: TokenCount
    completedPrompt?: string
    imageKey?: string
    contextHash?: string
    scriptHash?: string
    checkpointId?: string
    resumed?: boolean
    [field: string]: unknown
  }
  quota?: object
  receiptSource?: string
  activity?: object[]
  structuredReview?: boolean
  integrationBudget?: object
  taskId?: string
  origin?: string
  prompt?: string
  publicSummary?: string
  cliExitedAt?: string
  receipt?: string
  confirmedStoppedBy?: string
  repairRound?: number
  operationId?: string
  contextPreset?: string
  tool?: { name: string; free?: boolean; manifest?: string; proposalHash?: string; [field: string]: unknown }
  orchestrationMcp?: object
  settlements?: {
    source?: string
    billedMicros?: number | null
    at: string
    outcome?: string
    reference?: string
    usage?: TokenCount
  }[]
}

import type { DecisionTier } from '../../packages/protocol/enums.mts'
import type { CompanionStamp } from '../../packages/protocol/index.mts'

export type { DecisionTier }
export type VerificationTier = 'V0' | 'V1' | 'V2'
export interface ReconSnapshot {
  isGitRepo: boolean
  headCommit: string | null
  dirtyPaths: string[]
  explicitPaths: string[]
  candidatePaths: string[]
  candidateHints?: {
    path: string
    score: number
    matchedSymbols?: string[]
    matchedLiterals?: string[]
    lines?: number
  }[]
  totalTrackedFiles: number
  detectedRunners: ('node_test' | 'vitest' | 'pytest' | 'cargo' | 'tsc' | 'biome')[]
  elapsedMs: number
  lineCounts?: Record<string, number>
  requestedPaths?: number
  partial?: boolean
}
export interface L1TriageOutput {
  route: 'routine_text' | 'routine_code' | 'escalate_complex'
  taskType:
    | 'feature_development'
    | 'bug_fix'
    | 'refactor'
    | 'testing'
    | 'research'
    | 'docs'
    | 'integration'
    | 'other'
  difficulty: 'low' | 'medium' | 'high'
  writeScope: string[]
  needsIndependentReview: boolean
  acceptance: string[]
  why: string
}
export type PlanState = {
  decisionTier?: DecisionTier
  verificationTier?: VerificationTier
  [field: string]: unknown
  nodes: StepSpec[]
  strategy: string
  schemaVersion: number
  taskType: string
  goal: string
  complexity: string
  risk: string
  assumptions: string[]
  blockingQuestions: string[]
  acceptanceCriteria: { id: string; scope?: string; required?: boolean; description?: string }[]
}
export interface JobState {
  decisionTier?: DecisionTier
  verificationTier?: VerificationTier
  recon?: ReconSnapshot
  environment?: Awaited<ReturnType<typeof import('./orchestration/environment.mts').checkEnvironment>>
  status: string
  plan: PlanState
  planVersion: number
  planHash: string
  invocations: RecordedCall[]
  mode: string
  workflow: string
  integrationBudget?: object
  blockedReason?: string
  budgetReason?: string
  failureReason?: string
  blockedNodeId?: string
  assignments: Record<string, string>
  documents: Record<string, string>
  outputs: Record<
    string,
    { files?: Record<string, string | null>; text?: string; attemptId?: string; [key: string]: unknown }
  >
  teamIds?: string[]
  authorizedApis?: string[]
  acpBindings?: Record<string, string>
  policy: RuntimePolicy
  nodeStates: Record<string, WorkNode>
  planning: PlanningSettings
  project: ProjectSettings
  selection: { preferred: string[]; candidates: string[]; autoHandoff: boolean }
  approvals: TaskApproval[]
  events: {
    id: string
    kind: string
    seq: number
    actor: string
    at: string
    planVersion: number
    payload: object
  }[]
  attempts: TrialAttempt[]
  decisions: { kind?: string; nodeId?: string; callId?: string; action?: string; [key: string]: unknown }[]
  evidence: import('./orchestration/acceptance.mts').AcceptanceState['evidence']
  reviews: {
    reason?: string
    conflictingReading?: string
    passed: boolean
    subjectHash?: string
    invocationId: string
    [field: string]: unknown
  }[]
  handoffs: Record<
    string,
    {
      from: string
      to: string
      reason: string
      at?: string
      selection?: object
      invocationId?: string
      reasons?: string[]
    }
  >
  testResult?: TestReceipt
  subjectHash?: string
  startedAt?: string
  replans: Revision[]
  recoveryPlan?: { reason: string; rerun: string[]; kept: string[]; feedback: string }
  repairs: Revision[]
  revisionHistory: Revision[]
  pendingRollback?: { rerun: string[]; feedback: string }
  repairCheckpoint?: {
    attempts: Record<string, string>
    planVersion: number
    round: number
    feedback: string
    reason: string
    nodeIds: string[]
    passed: string[]
  }
  context: Awaited<ReturnType<typeof import('./orchestration/projectContext.mts').prepareContext>>
  memory: { notes: { id: string; at: string; text: string }[] }
  workspaces: Record<
    string,
    {
      files?: Record<string, string>
      reads?: { path: string; line: number; end: number }[]
      reply?: { path?: string; line?: number; text?: string; [field: string]: unknown }
      forceFinish?: boolean
      turns: number
      key?: string
      id?: string
      revision?: number
      [field: string]: unknown
    }
  >
  localReceipts: Record<
    string,
    {
      digest: string
      data: {
        attemptId: string
        planHash: string
        checkpointId: string
        result: TurnResult
        contextPreset?: string
        [field: string]: unknown
      }
    }
  >
  projectRun?: { status: string; detail?: string; failure?: TestFailure }
  buildResult?: { status: string; partial?: boolean; detail?: string; failure?: TestFailure }
  reservations: {
    id: string
    taskId: string
    invocationId: string
    status: string
    unit: string
    adjustments?: { at: string; amount: number; reference?: string }[]
    [key: string]: unknown
  }[]
  operations: AuxiliaryOperation[]
  executionLeases: { status: string; invocationId: string; [key: string]: unknown }[]
  gitMerges: { key: string; file: string; conflict?: boolean; text?: string; [key: string]: unknown }[]
  checkpoint?: { invocationIds?: string[]; phase: string; cause: string; at: string; retryAt?: number }
  standby?: Record<string, string[]>
  winner?: string
  syntaxIssue?: string
  cancellation?: {
    attemptIds?: string[]
    reason?: string
    requestedBy?: string
    requestedAt?: string
    invocationIds?: string[]
    unresolvedInvocationIds?: string[]
    unresolvedAttemptIds?: string[]
  }
  integration?: {
    key: string
    file: string
    manual: number
    status: string
    conflicts: number
    resolver?: string
    [field: string]: unknown
  }[]
  localCheckAt?: string
  mergePending?: { id: string; [field: string]: unknown }
  mergeRetries?: string[]
  escalatedMerges?: string[]
  mergeDecisions?: { id: string; nodeId: string; key: string; text?: string }[]
  grants: ResourceGrant[]
  functionHistory?: Record<string, { key: string; messages: NonNullable<TurnResult['history']> }>
  launch?: {
    autoStart?: boolean
    submittedAt?: string
    startedAt?: string
    reason?: string
    channelRevision?: number
    binding?: string
    consentHash?: string
    grantDigest?: string
    billing?: {
      agentId: string
      providerId: string
      modelId: string
      connection: ResourceGrant['scope']['connection']
      ratesHash: string
    }[]
  }
  requestedAt?: string
  resumeStatus?: string
  reviewBatches?: object[]
  scopeDrafts?: Record<
    string,
    {
      changes: ScopeChange[]
      files: Record<string, string>
      baselineHash: string
      callId: string
      nodeId: string
      planHash: string
      attemptId: string
      [key: string]: unknown
    }
  >
  reviewedExtras?: string[]
  historyDegraded?: boolean
  firstCandidate?: string
  acceptance: import('./orchestration/acceptance.mts').AcceptanceState['acceptance']
}
export interface JobRecord {
  replan?: NonNullable<
    Awaited<ReturnType<typeof import('./orchestration/replan.mts').inspectReplan>>
  >['hint'] & { reviewers?: string[] }
  workspaceError?: string
  id: string
  title: string
  command: string
  workspacePath: string
  updatedAt: string
  createdAt: string
  stage: string
  orchestration: JobState
  channelId?: string
  executionThread?: string
  channelSeats?: { id: string; key: string; agentId: string; modelId?: string }[]
  collaborationRecords?: string[][]
  attachmentIds?: string[]
  writebackIssue?: string
}
export interface AgentRun {
  maxOutputTokens?: number
  quote?: { outputLimit: number; inputLimit?: number }
  onFinalReceipt?: (result: object) => void
  invocationId?: string
  orchestrationMcp?: { url: string; token: string; expires: number }
  timeoutMs?: number
  onProviderProgress?: (stage: string) => void
  directScope?: string
  conversationScope?: string
  onRequestId?: (id: string) => void
  bindAccount: (account: import('./orchestration/drivers/runtime.mts').AccountBinding) => boolean
  prompt: string
  signal: AbortSignal
  images?: string[]
  kind?: string
  nodeId?: string
  tools?: object[]
  outputSchema?: object
  proxyPort?: number
  repairRound?: number
  effectivePermissions?: object
  reasoningEffort?: string
  onDelta?: (frame: { type?: string; textDelta?: unknown }) => void
}
export type RuntimeMember = Driver & {
  probeFailure?: string
  contextPresetFor?: (request: AgentRun) => string | undefined
  current?: () => boolean
  prepare?: () => unknown
  preparePlanning?: (
    retry: boolean
  ) => Promise<{ status: string; reason?: string; remaining?: number | null }>
  contextWindow?: number
  library?: { images?: number; count: number; text?: string }
  capabilities?: {
    contextWindow?: number
    tags?: string[]
    roles?: string[]
    acp?: object
    inputTypes?: string[]
    tools?: unknown[]
  }
  experienceFor?: (
    node: StepSpec,
    plan: PlanState
  ) =>
    | ReturnType<ReturnType<typeof import('./orchestration/experience.mts').installExperience>['lookup']>
    | undefined
  health?: { remaining?: number | null; reason?: string; checkedAt?: string; status?: string }
}
export type InputFields = Record<string, unknown>

export interface WorkNode {
  repairStage?: 'none' | 'R1_INPLACE' | 'R2_HANDOFF' | 'R3_ESCALATED'
  inPlaceRepairs?: number
  updatedAt?: string
  retryReason?: string
  currentAttemptId?: string
  repairRound?: number
  started?: string
  pending?: boolean
  verdict?: string
  status: string
  reason?: string
  attemptId?: string
  agentId?: string
  attempts?: number
  reviewer?: string
  startedAt?: string
  endedAt?: string
}
export type TaskApproval = {
  reviewedCompanion?: CompanionStamp
  reviewedProjectTypes?: true
  gate: string
  decision: string
  planHash?: string
  approvedBy?: string
  at?: string
  subjectHash?: string
  [field: string]: unknown
}
export interface RuntimePolicy {
  budgets: {
    maxCalls: number
    maxWallMs: number
    maxCost?: { currency: string; amount: number }
    maxIntegrationTokens?: number
    maxTokens?: number
  }
  automation?: { maxReworks: number; autoDeliver: boolean; visualReserve?: number }
  approval: { plan: string; merge: string }
  requiredGates: string[]
  preference: string
  unknownResources: { grantsAllowed: boolean; allowedKinds: string[] }
}
export interface ProjectSettings {
  companions?: Record<string, string>
  writebackSource?: Record<string, string | null>
  workspaceIdentity?: string
  [property: string]: unknown
  files: string[]
  source: Record<string, string>
  shared: SharedFile[]
  references: string[]
  native: boolean
  nativeBase: { id: string; baselineHash: string; manifestHash: string }
  engineering: boolean
  adapter?: { version: number; id: string; mode: string }
  python?: boolean
  test: string
  pytest: import('./orchestration/pythonEnv.mts').PythonPlan
  suite: { hash: string; cases: CaseItem[]; source: string; companions?: string[]; complete?: boolean }
  fileOps: { kind: string; owner?: string; resolver?: string; from: string; to?: string }[]
  directoryOps: { from: string; to: string; dirs: string[]; files: string[] }[]
  projectTests: import('./orchestration/projectToolchains.mts').ProjectTestPlan
  baseline: Record<string, string | null>
  reviewedExtras?: {
    nodeId?: string
    callId?: string
    path: string
    value: string
    hash: string
    beforeHash: string | null
    kind: string
  }[]
  tree: { fingerprint: string }
  live: import('./orchestration/projectScripts.mts').LiveScripts
}
export interface PlanningSettings {
  tiered?: boolean
  team: {
    mode: string
    size: number
    members: string[]
    parallelism: number
    parallelAuthors?: { minimum: number; distinctModels: boolean }
    alternates?: string[]
    roles?: Record<string, string>
  }
  why?: string
  memberCount: number
  minFunctionCases: number
  batchReview: { paths: number; kib: number }
  native: boolean
  repair: string
  corrections: number
  repairHint?: string
  references: string[]
  test: string | null
  proposeFiles: boolean
  conversationExecution?: boolean
  restrictReads?: true
  autoScopeLimit?: number
  forbiddenPaths?: string[]
  independentReview?: boolean
  requestedReviewer?: string
  runCompanion?: boolean
  companionTest?: CompanionStamp
  projectTypes?: true
  reviewRoot?: string
  draftUnit?: boolean
  engineering: boolean
  files: string[]
  fileOps: ProjectSettings['fileOps']
  directoryOps: ProjectSettings['directoryOps']
  python: boolean
  pytest: boolean
  generateTests: boolean
  live: ProjectSettings['live']
  acceptance: string[]
  visual: boolean
  visualAgent: string
  browser: boolean
  projectTests: ReturnType<typeof import('./orchestration/adapterCatalog.mts').projectTargets>
  discovery: {
    receipt: ProjectSettings['nativeBase']
    visited?: number
    total?: number
    matched?: string[]
    excluded: string[]
    version: number
  }
  subtasks: { members: string[]; max: number; parallel: number; fileDrafts?: boolean }
  textOnly: boolean
  mcp: Awaited<ReturnType<ReturnType<typeof import('./mcpManager.mts').createMcpManager>['bindTask']>>
  checks: object[]
}
export interface TrialAttempt {
  lesson?: { code: string }
  learningGeneration?: number
  difficulty?: string
  duty?: string
  taskType?: string
  targetChecks?: import('./orchestration/targetedChecks.mjs').TargetCheck[]
  checks?: { passed: boolean; file?: string }[]
  observations?: {
    evidenceId: string
    planVersion: number
    file: string
    status: string
    caseIds?: string[]
  }[]
  resultHash?: string
  id: string
  nodeId: string
  agentId: string
  role?: string
  files?: Record<string, string | null>
  status: string
  planVersion?: number
  hash?: string
  [field: string]: unknown
}
export type Revision = {
  reason: string
  at?: string
  rollbackIds?: string[]
  changed?: string[]
  previous?: Record<string, string>
  owners?: string[]
  round?: number
  feedback?: string
  nodeIds?: string[]
  rerun?: string[]
  kept?: string[]
  planVersion?: number
  [field: string]: unknown
}
export interface TestReceipt {
  status: string
  passed?: number
  failure?: TestFailure
  engine?: string
  detail?: string
  exitCode?: string | number | null
  observed?: { id: string; status: string }[]
  coveragePending?: string[]
  presentationFailure?: boolean
  layoutOnly?: boolean
  screenshots?: {
    status: string
    issues: string[]
    name: string
    imageId?: string
    caseId: string
    width: number
    height: number
    detailId?: string
    inventory?: { overflow?: boolean; titles: string[] }
    resources?: string[]
    requests?: { target: string; status: number }[]
  }[]
  cases?: { id: string; status: string }[]
  tests?: number
  targets?: object[]
  skipped?: number
  todo?: number
  failures?: number
  discovered?: number
  baselineHash?: string
  collectionHash?: string
  visual?: {
    status: string
    caseId?: string
    agentId: string
    invocationId?: string
    images?: string[]
    titles?: string[]
    recheck?: { invocationId: string; observations?: object[] }
    detailId?: string
    observations?: { title: string; seen: string; viewport: string; verdict: string }[]
    incompleteObservations?: boolean
    target?: string
    desktop?: string
    mobile?: string
  }
  testHash?: string
}
export type CaseItem = {
  id: string
  file: string
  title: string
  kind: string
  input: unknown[]
  expected: unknown
  criterion: number
}
export type TestFailure = { summary: string; paths: string[]; kind?: string; [key: string]: unknown }
export type SharedFile = { file: string; writers: string[]; resolver?: string }
export type DraftInput = {
  title: string
  command: string
  workspacePath: string
  mode: string
  customPlan?: PlanState
  collaboration?: { author: string; reviewer: string; maxReworks?: number }
  singleAgent?: string
  selection?: { candidates?: string[]; preferred?: string[]; autoHandoff?: boolean }
  preference?: string
  approvalPolicy?: { plan?: string; merge?: string }
  budgets?: Partial<RuntimePolicy['budgets']>
  automation?: Partial<NonNullable<RuntimePolicy['automation']>>
  context?: { images?: string[] }
  team?: Partial<PlanningSettings['team']>
  planning?: Partial<Omit<PlanningSettings, 'fileOps' | 'directoryOps' | 'live'>> & {
    live?: Parameters<typeof import('./orchestration/projectScripts.mts').resolveScripts>[1]
    fileOps?: ProjectSettings['fileOps']
    directoryOps?: { from: string; to: string }[]
  } & { adapter?: string; test?: string; targets?: string[]; exploration?: { exclude?: string[] } }
  unknownResources?: { grantsAllowed?: boolean; allowedKinds?: string[] }
  project?: {
    strategy: string
    files: string[]
    members: string[]
    batchReview?: PlanningSettings['batchReview']
    secondFiles?: string[]
    references?: string[]
    test?: string
  }
}
export type ChatBody = {
  action?: string
  revision?: number
  optionKey?: string
  taskId?: string
  regenerate?: string
  libraryIds?: string[]
  cards?: boolean
  modelId?: string
  incremental?: boolean
  message: string
  key: string
  fresh?: boolean
  groupHistory?: boolean
  batch?: string
  peer?: string
  thread?: string | null
  quote?: string | null
  target?: string | null
  attachment?: { name: string; text?: string; image?: string }
  attachments?: NonNullable<ChatBody['attachment']>[]
  handoff?: boolean
  resolveRound?: string
  quickKey?: string
  context?: boolean
  contextAt?: string
  [key: string]: unknown
}
