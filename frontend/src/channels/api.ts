import { fetchJson } from '../services/api'
export type Option = {
  canRelay?: boolean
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
export type Round = {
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
export type Message = {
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
  profile?: { modelId: string; driverId: string; reasoningEffort: string }
}
export type Receipt = {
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
  at: string
}
export type RelayProgress = {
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
export type Desk = (
  id?: string,
  tab?: 'relay' | 'files' | 'terminal' | 'preview' | 'diff' | 'chat' | 'crew'
) => void
const base = '/api/orchestration/channels'
const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) })
export const channels = {
  running: () => fetchJson<{ relays: Running[] }>(base + '/running'),
  local: () => fetchJson<{ channels: Channel[]; people: Person[] }>(base + '/local'),
  activity: (id: string) =>
    fetchJson<{ activity: Activity[] }>(base + '/' + encodeURIComponent(id) + '/activity'),
  index: () => fetchJson<{ people: Person[]; channels: Channel[] }>(base, undefined, 40000),
  save: (body: unknown) => fetchJson<{ channel: Channel }>(base, post(body), 40000),
  room: (id: string, body?: unknown) =>
    fetchJson<Room>(
      base + '/' + encodeURIComponent(id) + '/room',
      body ? post(body) : undefined,
      body ? ('relay' in Object(body) ? 2250000 : 200000) : 15000
    ),
  search: (query: string) => fetchJson<{ hits: Hit[] }>(base + '/search', post({ query })),
}
export const strength = (s: string) =>
  ({ low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大', ultra: '极致', persistent: '持续' })[
    s
  ] || s
export const modelName = (o: Pick<Option, 'model'>) =>
  ({
    'gemini-4-carbon': '碳猫猫',
    'gemini-4-neon': '氖猫猫',
    'gemini-4-hydrogen': '氢猫猫',
    'gemini-helium': '氦猫猫',
  })[o.model] ||
  o.model.replace(
    /^claude-(opus|sonnet)-(\d+)-(\d+)$/i,
    (_, tier, a, b) => 'Claude ' + (tier === 'opus' ? 'Opus' : 'Sonnet') + ' ' + a + '.' + b
  )
export const detail = (o?: Option) =>
  o ? modelName(o) + (o.effort ? ' · ' + strength(o.effort) : '') : '待重新选择'
export const avatar = (id: string, o?: Option) =>
  id === 'codex' ? 'gpt' : id === 'neko' ? (o?.agentId ?? id) : id
export const option = (p: Person | undefined, s: Seat) => p?.options.find((o) => o.key === s.key)
export const seat = (p: Person): Seat => ({ id: p.id, key: p.defaultKey, role: '' })

export const memberName = (id: string) =>
  ({ codex: '小龙', claude: '小克', neko: '猫猫', dsh: '大肥鱼' })[id] ??
  (id.startsWith('neko:claude-') ? '小克' : id.startsWith('neko:gemini-') ? '猫猫' : undefined)
