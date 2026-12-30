import type {
  JobRecord,
  JobState,
  RecordedCall,
  RuntimeMember,
  SqlStore,
  StepSpec,
  StoreHandle,
} from '../../contracts.mjs'
import type { createGrantChecks } from './grantChecks.mts'
import type { createRepairFlow } from './repairFlow.mts'
import type { createReservation } from './reservation.mts'
import type { createTurnExecutor } from './turnExecutor.mts'
import type { createWaveScheduler } from './waveScheduler.mts'
export type TransitionStep = (task: JobRecord, now: string, db: SqlStore) => JobState | undefined
export type WorkGroup = Map<string, AbortController>
export type ParticipantScope = Pick<JobRecord, 'channelSeats'> & {
  orchestration: { project?: unknown; planning?: unknown }
}
export interface EngineServices {
  agents: RuntimeMember[]
  participants: (task: ParticipantScope) => RuntimeMember[]
  readMembers?: (id: string) => ParticipantScope
  prepareSeats?: (seats: NonNullable<JobRecord['channelSeats']>) => Promise<unknown>
  flights: () => StoreHandle['flights']
  independent: (agent: RuntimeMember, task: JobRecord, call: RecordedCall) => boolean
  environment: ReturnType<typeof import('../routes/projects.mts').projectServices>['environment']
  mcp?: ReturnType<typeof import('../../mcpManager.mts').createMcpManager>
  pythonExecutable?: string
  pythonWheels?: string
  fileOptions: {
    protectedPaths: string[]
    includeOutputs?: string[]
    review?: import('../reviewedChecks.mts').LocalReview
    staticReview?: import('../reviewedChecks.mts').StaticReview
  }
  imagesFor: (task: JobRecord, agent: RuntimeMember) => Promise<string[] | undefined>
  skillsFor: (
    task: JobRecord,
    agent: RuntimeMember
  ) => Promise<{ text: string; names: string[] } | undefined> | undefined
  checks: { delivery?: unknown }
  resources?: import('../../contracts.mjs').BillingResources
  update: (id: string, kind: string, step: TransitionStep) => JobRecord | undefined
  hash: (value: unknown) => string
  deliver: (task: JobRecord) => Promise<unknown>
  browser?: import('../runProject.mts').LiveBrowser & import('../browserCases.mts').BrowserRunner
  saveImages: StoreHandle['saveImages']
  readImage: StoreHandle['image']
  isOnline?: () => boolean
  withProfiles: (agents: RuntimeMember[]) => RuntimeMember[]
  originFor: (agent: RuntimeMember) => string
  learningStamp: () => number | undefined
  suggestLesson?: (task: JobRecord, node: StepSpec, origin: string) => { code: string } | undefined
  onSummary?: (payload: object) => void
  onTerminal?: (
    payload: {
      taskId: string
      invocationId: string
      row: import('../../contracts.mjs').TerminalEntry
      workspaceId: string
      agentId: string
      nodeId: string
    },
    archived?: boolean
  ) => void
  nativeHome: string
  read: (id: string) => JobRecord
  env: NodeJS.ProcessEnv
}
type Internal = {
  lifecycle: { closed: boolean }
  projectRuns: Set<Promise<unknown>>
  localCliCalls: Map<string, { id: string; work: Promise<unknown>; cancelling?: boolean }>
  verifiedGrants: ReturnType<typeof createGrantChecks>['verifiedGrants']
  markStarted: ReturnType<typeof createGrantChecks>['markStarted']
  settle: ReturnType<typeof createRepairFlow>['settle']
  progress: ReturnType<typeof createRepairFlow>['progress']
  reserve: ReturnType<typeof createReservation>
  invoke: ReturnType<typeof createTurnExecutor>
  waitOffline: ReturnType<typeof createWaveScheduler>['waitOffline']
  wave: ReturnType<typeof createWaveScheduler>['wave']
  plan: ReturnType<typeof createWaveScheduler>['plan']
  runSlot: ReturnType<typeof createWaveScheduler>['runSlot']
}
export type Services<K extends keyof EngineServices | keyof Internal> = Pick<EngineServices & Internal, K>
