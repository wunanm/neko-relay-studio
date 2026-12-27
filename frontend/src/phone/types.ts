// This is the phone projection. A device never receives a desktop task,
// command runner, unshared project roster, or full model configuration.
export type Seat = {
  id: string
  key: string
  name: string
  ready: boolean
  canRelay: boolean
  role?: string
  avatar?: string
}
export type Channel = {
  id: string
  revision: number
  kind: 'group' | 'direct'
  members: Seat[]
  title: string
  pin?: number
}
export type Message = {
  id: string
  kind: string
  sender?: string
  target?: string
  at: string
  text: string
  quote?: string
  thread?: string
  collapsed?: boolean
  batch?: boolean
  roundtable?: boolean
  unconfirmed?: boolean
  transferable?: boolean
  delivery?: { id?: string; title: string; files?: number }
  relay?: {
    root: string
    kind: string
    author?: string
    reason?: string
    question?: { prompt?: string; options?: string[] }
  }
}
export type Activity = {
  key: string
  target: string
  partial?: string
  canCancel: boolean
  relay?: { root: string }
}
export type Delta = {
  messages?: Message[]
  activity?: Activity[]
  chunk?: { key: string; offset: number; text: string }
}
export type RoomFrame = Delta & { snapshot?: Delta; resumed?: boolean }
export type Rights = {
  chat?: boolean
  approve?: boolean
  planOnly?: boolean
  write?: boolean
  amend?: boolean
  member?: string | null
}
export type TaskRef = { id: string; status: string; title: string }
export type Task = TaskRef & {
  labels?: Record<string, string>
  command: string
  updatedAt: string
  version: number
  maxCalls: number
  calls: number
  amend: boolean
  gate?: { gate: 'plan' | 'merge'; reason: string; digest?: string; write: boolean } | null
  usage: (number | null)[]
  targets?: string[]
  references?: string[]
  partial?: boolean
  nodes: { member?: string | null; status: string; goal: string; files?: string[] }[]
  activity: { member?: string; status: string; at: string; summary?: string; quota?: number | null }[]
  events: { status: string; phone?: boolean; at: string }[]
  checks: { name: string; status: string }[]
  files: { file: string; before: string; content: string }[]
}
export type Snapshot = {
  channels?: Channel[]
  rights: Rights
  task?: Task | null
  tasks: TaskRef[]
  until: number
  revision: string
}
export type Clock = (value: string | number) => string
export type Ask = (title: string, description: string, run: () => void) => void
export type Payload = Record<string, unknown>
export type ChatActions = {
  dismissPreview: () => void
  time: Clock
  watch: (id?: string) => void
  post: (url: string, data: Payload) => Promise<unknown>
  ask: Ask
  toast: (text: string) => void
  canSubmit: () => boolean
  openTask: (id: string) => void
}
export type TaskActions = {
  time: Clock
  ask: Ask
  notice: (text: string) => void
  perform: (url: string, data: Payload) => Promise<void>
  nonce: () => string
}
