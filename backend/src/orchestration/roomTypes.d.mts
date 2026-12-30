import type { ChatBody, TokenCount } from '../contracts.mjs'
import type { ChannelSeat, PreparedMessage } from './channels.mts'
export type Bound = NonNullable<PreparedMessage['agent']>
export type Room = ReturnType<typeof import('./room.mts').createRoom>
export type RoomOwner = { active: (pid: number, lease: string) => boolean; acquire: () => string }
export type Message = {
  key: string
  thread: string | null
  peer: string
  target: string | null
  sender: string
  quote: string | null
  kind: string
  text: string
  cards?: boolean
}
export type StoredMessage = Omit<Message, 'key'> & {
  id: string
  profile?: object | string
  relay?: { kind?: string; question?: { prompt: string } }
  [field: string]: unknown
}
export type Body = ChatBody & {
  target: string
  relay: {
    limit: number
    members: ChannelSeat[]
    mode?: string
    extended?: boolean
    reviewer?: string
    maxChars?: number
    reworks?: number
    compact?: boolean
    format?: string
    rounds: number
    summarize: boolean
    background?: unknown
  }
}
export type Roster = Map<string, ChannelSeat & { name: string }>
export type Result = {
  completion?: unknown
  status: string
  summary?: string
  projectNotice?: string
  reason?: string
  usage?: TokenCount
  toolCalls?: object[]
  billedMicros?: number
}
export type RelayOutcome = {
  kind: string
  candidate: string | null
  mode?: string
  reviewer?: string | null
  reworks?: number
  chars?: number | null
  maxChars?: number | null
}
export type RelayPlan = {
  root: string
  mode?: string
  limit: number
  index: number
  members: string[]
  result: RelayOutcome
  reviewing: boolean
  stage?: string
  repair?: object | null
  learning?: number
  stop: string
  next?: object | null
  from?: string | null
  goal: string
  original?: string | null
  hint: (target: string) => string
  decide: (response: Result, target: string, usage: TokenCount | undefined, key: string) => string
}
export type TableSeat = {
  root: string
  mode?: string
  index: number
  limit: number
  stage?: string
  members: string[]
  reviewing: boolean
  repairing: boolean
  reviewer?: string | null
}
export type Turn = {
  channelId: string
  key: string
  visible: boolean
  target: string
  controller: AbortController
  phase: string
  relay?: TableSeat
  batch?: string
  thread: string | null
  exploring: boolean
  seq: number
  partial: string
  started: number
}
export type Activity = Pick<
  Turn,
  'key' | 'target' | 'thread' | 'seq' | 'partial' | 'started' | 'relay' | 'phase'
>
export type Change = (channel: string, keys?: string[], chunk?: object, invalidate?: boolean) => void
export type Access = ReturnType<typeof import('./projectDiscussion.mts').authorizeProject>
export type Finish = ReturnType<typeof import('./consultation.mts').beginConsultation>
export type Deadline = ReturnType<typeof import('./consultationDeadline.mts').consultationDeadline>
export type Timing = ReturnType<Deadline['snapshot']>
export type Save = (entry: Message, original?: unknown) => void
export type TextFile = { name: string; text: string }
export type Material = {
  role?: string
  attachment?: TextFile
  attachments?: TextFile[]
  library?: string
  history?: string[][]
  context?: (string | string[])[]
  message?: string
}
