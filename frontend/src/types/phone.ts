export type PhoneScope = { channel?: string; task?: { id: string; title: string } }
export type {
  PhoneChannel,
  PhoneDevice,
  PhoneRequest,
  PhoneRights,
  PhoneStatus,
} from '../../../packages/protocol/phone.mts'
