// Shared evidence fields consumed by the local verification scripts.
import { unpackTask as unpack } from '../src/orchestration/taskStorage.mjs'
export function unpackTask(db: Parameters<typeof unpack>[0], body: unknown) {
  if (typeof body !== 'string') throw Error('Snapshot task body is missing or malformed')
  return unpack(db, body)
}
export type Usage = { input: number; output: number; cached?: number }
export type Invocation = {
  id: string
  agentId: string
  modelId: string
  kind: string
  nodeId: string
  status: string
  reason?: string
  native?: { id?: string; resumed?: boolean; totals?: Usage; assemblyMode?: string; threadId?: string }
  usage?: Usage
  activity?: { kind: string; status: string }[]
  integrationBudget?: number
  promptBytes?: number
  contextBytesSaved?: number
  validationError?: string
  confirmedStoppedBy?: string
  attemptId?: string
  origin?: string
  providerCallState?: string
  receiptSource?: string
  estimateMicros?: number
}
export type Ledger = {
  agentId: string
  phase: string
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  cacheReadTokens?: number
  estimatedCny?: number
}
export type Reservation = { invocationId: string; unit: string; actualAmount: number; status: string }
export type Lease = { invocationId: string; status: string }
export type Integration = {
  file: string
  conflicts: number
  status: string
  manual?: number
  resolver: string
  writers: string[]
}
export type Repair = {
  round: number
  reason?: string
  owners: string[]
  visualReserve?: boolean
  nodeIds: string[]
  reused?: string[]
}
export type PlanNode = { id: string; writeScope: string[]; duty?: string }
export type Seat = { id: string; key: string }
export type Option = {
  key: string
  modelId: string
  driver: string
  ready: boolean
  reason?: string
  canExplore?: boolean
  canRelay?: boolean
  standby?: boolean
  agentId: string
}
export type Member = { id: string; defaultKey: string; options: Option[] }
export type Message = {
  kind: string
  text: string
  id: string
  sender?: string
  quote?: string
  target?: string
  relay?: { kind: string; reason?: string; minutes?: Record<string, string[]> }
  profile?: {
    exploration?: {
      steps: number
      bytes: number
      records: { path: string; startLine: number; endLine: number }[]
    }
    memberId: string
    driverId: string
    modelId: string
  }
}
export type BrowserCase = { kind: string; file: string; input: unknown[] }
export type BatchRun = {
  name: string
  start: number
  end: number
  dir?: string
  code: number | null
  signal: NodeJS.Signals | null
}

// Keep HTTP test assumptions at the boundary. A call returning no evidence must
// fail the check instead of being silently converted to an empty successful run.
type TrialTask = {
  id: string
  workspacePath: string
  updatedAt: string
  command: string
  writebackIssue?: string
  orchestration: {
    status: string
    blockedReason?: string
    failureReason?: string
    assignments: Record<string, string>
    plan: { nodes: (PlanNode & { dependsOn: string[] })[] }
    planVersion: number
    planHash: string
    subjectHash: string
    grants: object[]
    planning: { visual?: boolean; native?: boolean; checks: unknown; mcp: { hash: string } }
    project: {
      source: Record<string, string>
      nativeBase?: object
      files: string[]
      references: string[]
      suite: { cases: BrowserCase[]; complete: boolean; companions: string[] }
      test: string
      shared: object[]
      pytest: { hash: string }
      directoryOps: { from: string; to: string }[]
      fileOps: { kind: string; owner: string }[]
      live: { web: { key: string } }
    }
    testResult: {
      status: string
      tests: number
      screenshots: { width: number; requests: { method: string; status: number }[] }[]
      visual?: { status: string }
      baselineHash: string
      discovered: number
      passed: number
      skipped: number
      coveragePending?: string[]
      detail?: string
    }
    buildResult?: { status: string }
    projectRun?: { status: string }
    documents: Record<string, string>
    outputs: Record<string, { files: Record<string, string> }>
    integration: Integration[]
    invocations: Invocation[]
    repairs: Repair[]
  }
}
type Receipt = {
  messageId: string
  phase: string
  agentId: string
  driver: string
  model: string
  memberId: string
  input: number
  output: number
}
type RoomChannel = {
  id: string
  revision: number
  usage: { missing: number }
  preferences: { project: { id: string } }
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function task(value: unknown): TrialTask {
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !record(value.orchestration) ||
    typeof value.orchestration.status !== 'string'
  )
    throw Error('Missing task receipt')
  return value as TrialTask
}
export function evidence(body: Record<string, unknown>) {
  function rows<T>(key: string, fields: string[]): T[] {
    const list = body[key]
    if (!Array.isArray(list) || !list.every((row) => record(row) && fields.every((f) => f in row)))
      throw Error(`Invalid evidence for ${key}`)
    return list
  }
  return {
    get people() {
      return rows<Member>('people', ['id', 'options'])
    },
    get messages() {
      return rows<Message>('messages', ['id', 'kind', 'text'])
    },
    get receipts() {
      return rows<Receipt>('receipts', ['phase'])
    },
    get channel() {
      if (!record(body.channel) || typeof body.channel.id !== 'string') throw Error('Missing channel')
      return body.channel as RoomChannel
    },
    get started() {
      return body.started === true
    },
    get task() {
      return task(body.task)
    },
    get tasks() {
      return rows<unknown>('tasks', ['id']).map(task)
    },
    get agents() {
      return rows<{ agentId: string; health: { status: string } }>('agents', ['agentId', 'health'])
    },
    get ledger() {
      return rows<Ledger>('ledger', ['agentId', 'phase'])
    },
  }
}
