import type {
  ChannelRequest,
  RoomRequest,
  ChangePreferencesRequest,
} from '../../../packages/protocol/index.mts'
import { fetchJson } from '../services/api'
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
export type Job = { id: string; updatedAt?: string; title: string; version: number; status: string }
export type Channel = {
  preferences?: {
    pin?: number
    prior?: boolean
    history?: boolean
    relay?: import('./RelayGrantSheet').Grant | null
    preset?: import('./RelayGrantSheet').Grant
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
export type Hit = { channelId: string; id: string; thread?: string; text: string }
export type DrawerTab = 'relay' | 'files' | 'terminal' | 'preview' | 'diff'
export type Panel = (
  id: string,
  tab: DrawerTab,
  go: (tab: DrawerTab) => void,
  discuss: (text: string, image?: string) => void
) => React.ReactNode
export type Desk = (id?: string, tab?: DrawerTab) => void
const base = '/api/orchestration/channels'
const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) })
export const channels = {
  standby: (id: string, revision: number, optionKey: string) =>
    fetchJson<{ started: boolean }>(
      `${base}/${encodeURIComponent(id)}/standby`,
      post({ revision, optionKey })
    ),
  detect: (id: string) => fetchJson<{ result: string }>(`${base}/detect`, post({ id })),
  preferences: (id: string, body: ChangePreferencesRequest) =>
    fetchJson<{ channel: Channel }>(`${base}/${encodeURIComponent(id)}/preferences`, post(body)),
  draft: (id: string, thread: string, value?: unknown) =>
    fetchJson<{ draft?: import('./drafts').Draft & { revision?: number } }>(
      `${base}/${encodeURIComponent(id)}/preferences`,
      post({ action: 'draft', thread, value })
    ),
  taskDirectory: (id: string, binding: string) =>
    fetchJson<{ workspacePath: string }>(
      `${base}/${encodeURIComponent(id)}/files`,
      post({ binding, taskDirectory: true })
    ),
  files: (id: string, taskId?: string, path?: string, binding?: string) =>
    fetchJson<{ files?: string[]; content?: string; truncated?: boolean }>(
      `${base}/${encodeURIComponent(id)}/files`,
      post({ taskId, path, binding })
    ),
  local: () => fetchJson<{ channels: Channel[]; people: Person[] }>(`${base}/local`),
  activity: (id: string) => fetchJson<{ activity: Activity[] }>(`${base}/${encodeURIComponent(id)}/activity`),
  index: () => fetchJson<{ people: Person[]; channels: Channel[]; guides?: Guide[] }>(base, undefined, 40000),
  save: (body: ChannelRequest) => fetchJson<{ channel: Channel }>(base, post(body), 40000),
  postMessage: (id: string, body: object) =>
    fetchJson<{ accepted: true }>(
      `${base}/${encodeURIComponent(id)}/room`,
      post({ ...body, incremental: true }),
      'relay' in body ? 2250000 : 'explore' in body ? 255000 : 200000
    ),
  room: (id: string, body?: RoomRequest) =>
    fetchJson<Room>(
      `${base}/${encodeURIComponent(id)}/room`,
      body ? post(body) : undefined,
      body ? ('relay' in Object(body) ? 2250000 : 200000) : 15000
    ),
  search: (query: string) => fetchJson<{ hits: Hit[] }>(`${base}/search`, post({ query })),
}
export const strength = (value: string) =>
  ({ low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大', ultra: '极致', persistent: '持续' })[
    value
  ] || value
export const modelName = (route: Option) => route.modelLabel ?? route.model
export const detail = (routeChoice?: Option) =>
  routeChoice
    ? modelName(routeChoice) + (routeChoice.effort ? ` · ${strength(routeChoice.effort)}` : '')
    : '待重新选择'
export const avatar = (id: string, route?: Option) => route?.avatar ?? id
export const option = (person: Person | undefined, value: Seat) =>
  person?.options.find((routeChoice) => routeChoice.key === value.key)
export const seat = (person: Person): Seat => ({ id: person.id, key: person.defaultKey, role: '' })

export function memberName(id: string, people: Person[]) {
  return people.find((person) => person.id === id || person.options.some((route) => route.agentId === id))
    ?.name
}
