import type { DraftInput, JobRecord, SqlStore } from '../../contracts.mjs'
import type { TransitionStep } from '../engine/services.mjs'
export type RouteConnection = {
  connectionId?: string
  providerId?: string
  displayName?: string
  accessMode?: string
  authStatus?: string
  accountLabel?: string
  configVersion?: string | number
  accountKey?: string | null
}
export type CommandBody = DraftInput & {
  invocationIds?: string[]
  confirmedStopped?: boolean
  invocationId?: string
  reference?: string
  outcome?: string
  scope?: string
  maxCalls?: number
  conflictId?: string
  digest?: string
  kind?: string
  limits?: import('../../contracts.mjs').ResourceGrant['limits']
  expiresAt?: string
  connection?: object
  providerId?: string
  resourceKeys?: string[]
  idempotencyKey: string
  launch?: string
  channelId?: string
  channelRevision?: number
  memory?: { version: number; ids: string[] }
  decision: string
  expectedUpdatedAt: string
  subjectHash: string
  planHash: string
  planVersion: number
  gate: string
  note: string
  reason: string
  reviewer: string
  nodeId: string
  reviewedBatches: string[]
  reviewedWriteback?: import('../incremental.mts').WritebackReview
  reviewedExtras: { path: string; hash: string }[]
  confirmFileOps: boolean
  [field: string]: unknown
}
export type TaskCommand = {
  id: string
  actor: string
  action: string
  input: CommandBody
  scope: string
  retryWrite?: RouteRequest['retryWrite']
  checkAccess?: () => void
}
export type TransactionEntry = {
  rollback: () => Promise<void>
  cleanup: () => Promise<void>
  commit?: (db: SqlStore) => void
}
export type RunContext = {
  actor: string
  now: string
  env: NodeJS.ProcessEnv
  writeScopes: string[]
  requiredGates: string[]
  browser: boolean
  allowedKinds: string[]
  planHash?: string
  subjectHash?: string
  acceptanceDefHash?: string
}

import type { createOrchestrationApi } from '../api.mts'
import type { createApiStore } from '../apiStore.mts'
import type { driverRuntime } from '../driverPools.mts'
import type { notifier } from '../notifications.mts'
import type { createTaskRuntime } from '../taskRuntime.mts'
import type { projectServices } from './projects.mts'

type ApiOptions = Parameters<typeof createOrchestrationApi>[0]
type Store = ReturnType<typeof createApiStore>
type StoredTask = JobRecord
type Update = TransitionStep
interface Session {
  open: () => Promise<unknown>
  get: (id: string) => StoredTask
  store: Store
  writing: Set<string>
  pending: Map<string, string>
  historyErrors: Set<string>
  outputTails: Map<string, Map<string, NonNullable<import('../../contracts.mjs').RecordedCall['terminal']>>>
  notices: ReturnType<typeof notifier>
  record: (task: StoredTask, kind: string, actor: string, now: string) => StoredTask
  update: (id: string, kind: string, step: Update) => StoredTask | undefined
  afterWrite: Map<string, Array<{ kind: string; step: Update }>>
  publish: (task: StoredTask) => void
  isClosed: () => boolean
}
type Host = Pick<
  ApiOptions,
  | 'registry'
  | 'memberHub'
  | 'env'
  | 'mcp'
  | 'connections'
  | 'dataFile'
  | 'writeScopes'
  | 'requiredGates'
  | 'browser'
  | 'resources'
  | 'nativeHome'
  | 'integrationContext'
  | 'onWriteback'
  | 'legacyTask'
  | 'cardsAllowed'
> & {
  nativeHome: string
  env: NodeJS.ProcessEnv
  writeScopes: string[]
  requiredGates: string[]
  options: { includeOutputs?: string[]; protectedPaths: string[] }
}
export interface RouteServices {
  readonly host: Host
  readonly session: Session
  readonly project: ReturnType<typeof projectServices>
  readonly team: ReturnType<typeof createTaskRuntime>
  readonly runtime: ReturnType<typeof driverRuntime>
}

export interface RouteRequest {
  method: string
  pathname: string
  input?: Record<string, unknown>
  actor: string
  base: string
  checkAccess?: () => void
  retryWrite?: { id: string; token: string }
}
export type Dispatch = (request: RouteRequest) => Promise<unknown>
