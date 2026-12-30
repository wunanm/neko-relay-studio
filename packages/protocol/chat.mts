export type Grant = {
  extended?: boolean
  format: string
  reworks: number
  compact: boolean
  reviewer?: string
  maxChars?: number
  members: { id: string; key: string }[]
  limit: number
  revision: number
  first: string
}
export type Draft = {
  route?: 'auto' | 'memo'
  resolveRound?: string
  restored?: boolean
  text: string
  target?: string
  key?: string
  quote?: string
  handoff?: boolean
  taskId?: string
  contextAt?: string
}
export type Guide = { id: string; member: string; name: string; guide: string; experimental?: boolean }
export type Option = {
  contextWindow?: number
  experimental?: boolean
  modelLabel?: string
  avatar?: string
  textPreset?: string
  imagePreset?: string
  reviewOnly?: boolean
  standby?: boolean
  canRelay?: boolean
  canExplore?: boolean
  acpBinding?: string
  canExecute?: boolean
  executionPrice?: { input: number; output: number }
  nativeExecution?: boolean
  requiresSpendCap?: boolean
  image?: boolean
  recent?: { min: number; max: number; n: number }
  key: string
  driver: string
  agentId: string
  modelId: string
  model: string
  effort: string
  preferred: boolean
  ready: boolean
  reason?: string
  remaining?: number
  price: string
}
export type Person = { id: string; name: string; defaultKey: string; options: Option[] }
export type Seat = { id: string; key: string; role: string }
export type Job = {
  id: string
  createdAt?: string | null
  updatedAt?: string
  title: string
  version: number
  status: string
  executionThread?: string | null
}
export type Channel = {
  preferences?: {
    pin?: number
    prior?: boolean
    history?: boolean
    relay?: Grant | null
    preset?: Grant
    project?: { id: string; label: string } | null
  }
  legacy?: boolean
  id: string
  kind: 'group' | 'direct'
  title: string
  revision: number
  members: Seat[]
  tasks: Job[]
  last?: string
  updated: string
  usage: { calls: number; tokens: number; missing: number; unknown: number }
}
export type Exploration = {
  binding: string
  records: { path: string; startLine: number; endLine: number }[]
  steps: number
  bytes: number
}
export type Round = {
  mode?: 'roundtable' | 'pipeline'
  rounds?: 1 | 2
  summarize?: boolean
  minutes?: { consensus: string[]; differences: string[]; options: string[] }
  continuation?: string
  continuationTokens?: number | null
  chars?: number
  format?: string
  cleaned?: boolean
  measured?: { value: string; count: number }[]
  calls: number
  root: string
  kind: string
  candidate?: string
  author?: string
  reviewer?: string
  feedback?: string
  last?: string
  maxChars?: number
  reason: string
  reworks?: number
  tokens: number
  micros: number
  seconds: number
  unknown: number
  missing: number
  question?: { prompt: string; options: string[] }
}
export type TableStage = 'blind' | 'challenge' | 'minutes'
export type Message = {
  collapsed?: number
  delivery?: { id: string; title: string; files: number }
  batch?: string
  original?: string
  relay?: Round
  id: string
  sender: string
  target?: string
  quote?: string
  thread?: string
  kind: string
  at: string
  text: string
  cards: boolean
  unconfirmed?: boolean
  profile?: {
    libraryCount?: number
    roundtableStage?: TableStage
    exploration?: Exploration
    modelId: string
    driverId: string
    reasoningEffort: string
  }
}
export type Receipt = {
  explore?: string | null
  mode?: 'roundtable' | 'pipeline'
  stage?: TableStage
  quick?: number
  resume?: string
  step?: number
  rework?: number
  reviewing?: number
  messageId: string
  reportedTotal?: number | null
  relay?: string | null
  outcome?: string
  memberId?: string
  driver?: string
  effort?: string
  cached?: number
  thinking?: number
  history?: number
  preset?: string
  bytes?: number
  agentId: string
  model: string
  phase: string
  input: number | null
  output: number | null
  billed: number | null
  quota?: boolean
  reference?: {
    micros: number
    currency: 'CNY'
    updatedAt: string
    label: string
    input: number
    output: number
  }
  at: string
}
export type RelayProgress = {
  mode?: 'roundtable' | 'pipeline'
  stage?: TableStage
  root: string
  index: number
  limit: number
  members: string[]
  reviewer?: string
  reviewing?: boolean
  repairing?: boolean
}
export type Running = { channelId: string; target: string; relay: RelayProgress }
export type Activity = {
  phase?: 'preparing' | 'submitted' | 'streaming' | 'stopping'
  relay?: RelayProgress
  key: string
  target: string
  thread?: string
  partial: string
  started: number
}
export type Room = {
  advice?: { key: string; rounds: number; same: number; mean: number }[]
  activity?: Activity[]
  channel: Channel
  messages: Message[]
  active?: string
  receipts: Receipt[]
}
export type Hit = { channelId: string; id: string; thread?: string | null; text: string }
