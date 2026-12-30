export type {
  Activity,
  Channel,
  Delta,
  Message,
  Rights,
  RoomFrame,
  Seat,
  Snapshot,
  Task,
  TaskRef,
} from '../../../packages/protocol/phone.mts'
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
