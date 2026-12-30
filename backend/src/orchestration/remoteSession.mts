import { randomBytes, randomInt } from 'node:crypto'
import type { PhoneRights } from '../../../packages/protocol/phone.mts'
import type { mobileChannels } from './mobileChannels.mts'
import type { trustedPhones } from './trustedPhones.mts'

export type VerifiedPhone = NonNullable<Awaited<ReturnType<ReturnType<typeof trustedPhones>['authenticate']>>>

export type ApprovedDevice = Device & { rights: PhoneRights }

export type PhoneOptions = {
  onChange?: () => void
  tls: (
    address: string,
    stable: boolean
  ) => Promise<{ key: string | Buffer; cert: string | Buffer; fingerprint: string; caFingerprint?: string }>
  trusted?: ReturnType<typeof trustedPhones>
  exportCertificate?: () => unknown
  addresses?: () => { address: string; name: string; netmask?: string }[]
  now?: () => number
}

export type PhoneInput = {
  id: string
  revision: string
  nonce: string
  command: string
  updatedAt: string
  note: string
  scope?: unknown
  gate: string
  version: unknown
  digest: string
  decision: string
  channelId?: string
}

export type GateOptions = PhoneOptions & {
  describe: (task: string | undefined, channels: string[]) => Promise<{ title: string }>
  perform?: (device: ApprovedDevice, url: string, input: PhoneInput, check: () => void) => Promise<unknown>
  members: () => { id: string; name: string }[]
  chat?: ReturnType<typeof mobileChannels>
}

export const minute = 60000

export const secret = () => randomBytes(32).toString('base64url')

export const pin = () => String(randomInt(100000, 1000000))

export function deny(status: number, message: string): never {
  throw Object.assign(Error(message), { remoteStatus: status })
}

export type Device = {
  id: string
  identity?: string
  subnetPrefix?: string
  resumed?: boolean
  ids: string[]
  channels: string[]
  until: number
  proof: string
  cookie: string
  check?: string
  key?: string
  ip: string
  rights?: PhoneRights
  streams: Set<{ close: () => void; sync: () => void }>
  jobs: Map<string, string>
  requests: Map<string, { id: string; command: string }>
  busy?: boolean
  handoffs?: ReturnType<typeof import('./mobileHandoff.mts').createMobileHandoffs>
}

export type Link = {
  devices: Map<string, Device>
  until: number
  address: string
  pinUntil?: number
  code?: string | null
  cookie: string
  task?: string
  title: string
  channels: string[]
  stable: boolean
  fingerprint: string
  caFingerprint?: string
  server?: import('node:https').Server
  sockets: Set<import('node:stream').Duplex>
  host?: string
  url?: string
  unwatch?: () => void
  timer?: NodeJS.Timeout
}
