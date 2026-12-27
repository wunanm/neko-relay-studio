export type PhoneScope = { channel?: string; task?: { id: string; title: string } }
export type PhoneRights = {
  chat: boolean
  approve: boolean
  write: boolean
  amend: boolean
  member: string | null
  planOnly?: boolean
}
export type PhoneDevice = {
  canRemember?: boolean
  remembered?: boolean
  subnetPrefix?: string
  resumed?: boolean
  id: string
  check?: string
  until: number
  ip: string
  rights?: PhoneRights
}
export type PhoneChannel = { id: string; title: string; kind: 'group' | 'direct'; pin?: number }
export type PhoneStatus = {
  persistent?: boolean
  trustError?: boolean
  remembered?: number
  caFingerprint?: string
  cooldown: number
  addresses?: { name: string; address: string }[]
  availableChannels?: PhoneChannel[]
  channels?: string[]
  task?: string
  title?: string
  url?: string
  code?: string | null
  pinUntil?: number
  until?: number
  fingerprint?: string
  devices?: PhoneDevice[]
  members?: { id: string; name: string }[]
}
export type PhoneRequest =
  | { action: 'status' | 'renew' | 'stop' | 'exportCertificate' | 'forgetPhones' }
  | { action: 'revoke'; id: string }
  | ({
      action: 'allow'
      remember?: boolean
      rememberAccess?: boolean
      id: string
      check: string
    } & PhoneRights)
  | ({ action: 'start'; remember?: boolean; address: string; hours: number } & (
      | { task: string; channels?: string[] }
      | { channels: string[]; task?: string }
    ))
