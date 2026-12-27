import type {
  ChannelRequest,
  RoomRequest,
  ChangePreferencesRequest,
} from '../../../packages/protocol/index.mts'
import { rpc } from '../services/api'
import type { Option, Person, Seat } from '../../../packages/protocol/chat.mts'
export type {
  Guide,
  Option,
  Person,
  Seat,
  Job,
  Channel,
  Exploration,
  Round,
  TableStage,
  Message,
  Receipt,
  RelayProgress,
  Running,
  Activity,
  Room,
  Hit,
} from '../../../packages/protocol/chat.mts'
export type DrawerTab = 'relay' | 'files' | 'terminal' | 'preview' | 'diff'
export type PaneTarget = { path: string; attemptId?: string }
export type OpenPane = (tab?: DrawerTab, path?: string, attemptId?: string) => void
export type Panel = (
  id: string,
  tab: DrawerTab,
  go: OpenPane,
  discuss: (text: string, image?: string) => void,
  target?: PaneTarget
) => React.ReactNode
export type Desk = (id?: string, tab?: DrawerTab) => void
export const channels = {
  standby: (id: string, revision: number, optionKey: string) =>
    rpc.call('standby', { params: { id }, body: { revision, optionKey } }),
  detect: (id: string) => rpc.call('detect', { body: { id } }),
  preferences: (id: string, body: ChangePreferencesRequest) =>
    rpc.call('channelPreferences', { params: { id }, body }),
  draft: (id: string, thread: string) =>
    rpc.call('draft', { params: { id }, body: { action: 'draft', thread } }),
  saveDraft: (id: string, thread: string, value: { text: string } | null) =>
    rpc.call('saveDraft', { params: { id }, body: { action: 'draft', thread, value } }),
  taskDirectory: (id: string, binding: string) =>
    rpc.call('taskDirectory', { params: { id }, body: { binding, taskDirectory: true } }),
  files: (id: string, taskId?: string, path?: string, binding?: string) =>
    rpc.call('files', { params: { id }, body: { taskId, path, binding } }),
  local: () => rpc.call('local'),
  activity: (id: string) => rpc.call('activity', { params: { id } }),
  index: () => rpc.call('channels', { timeout: 40000 }),
  save: (body: ChannelRequest) => rpc.call('saveChannel', { body, timeout: 40000 }),
  postMessage: (id: string, body: RoomRequest) =>
    rpc.call('send', {
      params: { id },
      body: { ...body, incremental: true },
      timeout: 'relay' in body ? 2250000 : 'explore' in body ? 255000 : 200000,
    }),
  room: (id: string, body?: RoomRequest) =>
    body
      ? rpc.call('message', { params: { id }, body, timeout: 'relay' in body ? 2250000 : 200000 })
      : rpc.call('room', { params: { id }, timeout: 15000 }),
  search: (query: string) => rpc.call('channelSearch', { body: { query } }),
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
