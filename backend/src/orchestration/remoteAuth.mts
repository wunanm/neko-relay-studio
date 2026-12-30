import { randomBytes } from 'node:crypto'
import { required } from '../required.mts'
import { sameSecret } from '../runtimeSafety.mts'
import {
  type Device,
  deny,
  type GateOptions,
  type Link,
  minute,
  pin,
  secret,
  type VerifiedPhone,
} from './remoteSession.mts'
import { deviceSubnet } from './trustedPhones.mts'

export function phoneAuthentication({
  active,
  remove,
  expire,
  trusted,
  addresses,
  now,
  chat,
  notify,
}: {
  active: () => Link | null
  remove: (link: Link, id: string) => void
  expire: () => void
} & Pick<GateOptions, 'chat' | 'trusted'> & {
    addresses: NonNullable<GateOptions['addresses']>
    now: () => number
    notify: () => void
  }) {
  const attempts = new Map<string, { count: number; until: number }>()
  function checkPin(link: Link, ip: string, input: { code: string; key: string }) {
    for (const [key, value] of attempts) if (value.until <= now()) attempts.delete(key)
    if (!attempts.has(ip) && attempts.size >= 256) deny(429, '配对请求过多')
    const bucket = attempts.get(ip) ?? { count: 0, until: now() + minute }
    if (bucket.count >= 5) deny(429, '此设备已暂停配对 60 秒')
    if (!link.code) deny(410, '配对码已用过或过期，请在电脑上重新生成')
    if (!sameSecret(input.code, link.code)) {
      attempts.set(ip, bucket)
      if (++bucket.count >= 5) {
        // Rate-limit this source only. Other devices may still use the displayed PIN.
        bucket.until = now() + minute

        deny(429, '请在此设备上等待 60 秒')
      }
      deny(403, '配对码不正确')
    }
    attempts.delete(ip)

    if (link.stable && input.key && [...link.devices.values()].some((item) => item.key === input.key))
      deny(409, '此手机已在当前共享中连接')
    link.code = null
    notify()
  }
  async function join(
    link: Link,
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    input: { challenge: string; key: string; signature: string; code: string }
  ) {
    const ip = required(req.socket.remoteAddress, 'remoteAddress')
    const local = req.socket.localAddress
    const network = link.stable && addresses().find((a) => a.address === local)
    const subnetPrefix = network ? deviceSubnet(local, ip, network.netmask) : undefined
    if (link.stable && input.challenge) {
      const verified = await required(trusted, 'trusted').authenticate(link, ip, input, subnetPrefix)
      expire()
      if (!verified || active() !== link || !verified.current()) deny(403, '请重新配对')
      const prior = [...link.devices.values()].find((item) => item.key === input.key)
      if (prior) {
        // Never steal an active tab's cookie, bypass a fresh PIN check, or keep an
        // old tab's broader permissions alive when issuing a replacement session.
        if (prior.identity !== verified.id || prior.streams.size || prior.busy)
          deny(409, '此手机已在当前共享中连接')
        remove(link, prior.id)
      }
      if (link.devices.size >= 4) deny(409, '已达到设备上限')
      return issueSession(link, req, res, input, subnetPrefix, verified)
    }
    if (link.devices.size >= 4) deny(409, '已达到设备上限')
    checkPin(link, ip, input)
    return issueSession(link, req, res, input, subnetPrefix)
  }
  function issueSession(
    link: Link,
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    input: { key: string },
    subnetPrefix?: string,
    verified?: VerifiedPhone
  ) {
    const id = randomBytes(8).toString('hex'),
      proof = secret()
    const device: Device = {
      id,
      proof,
      cookie: secret(),
      check: pin(),
      ip: required(req.socket.remoteAddress, 'remoteAddress'),
      until: Math.min(link.until, now() + 2 * minute),
      ids: link.task ? [link.task] : [],
      channels: link.channels,
      streams: new Set(),
      jobs: new Map(),
      requests: new Map(),
    }
    if (link.stable && typeof input.key === 'string' && input.key.length <= 180)
      Object.assign(device, { key: input.key, subnetPrefix })
    if (verified) {
      const { access } = verified
      device.identity = verified.id
      device.resumed = true
      delete device.check
      device.until = Math.min(link.until, verified.until, access?.expiresAt ?? link.until)
      device.rights = {
        chat: access?.chat === true,
        approve: access?.approve === true,
        ...(access?.approve && { planOnly: true }),
        write: false,
        amend: false,
        member: null,
      }
      if (device.rights.chat) device.handoffs = chat?.handoffs?.()
    }
    link.devices.set(id, device)
    notify()
    res.setHeader(
      'Set-Cookie',
      link.cookie +
        '=' +
        id +
        '.' +
        device.cookie +
        '; Path=/; Max-Age=' +
        Math.ceil(((verified ? device.until : link.until) - now()) / 1000) +
        '; Secure; HttpOnly; SameSite=Strict'
    )
    return { check: device.check, proof }
  }
  function authenticate(link: Link, req: import('node:http').IncomingMessage) {
    // Cookies are host-wide. Require a tab-bound proof as well, even on a shared IP.
    const token = (req.headers.cookie || '')
      .split(/;\s*/)
      .find((v) => v.startsWith(`${link.cookie}=`))
      ?.split('=')[1]
    const [id, key] = (token || '').split('.')
    const ip = required(req.socket.remoteAddress, 'remoteAddress')
    const d = link.devices.get(id)
    function check() {
      expire()
      if (
        !d ||
        link !== active() ||
        !link.devices.has(id) ||
        d.ip !== ip ||
        !sameSecret(key, d.cookie) ||
        !sameSecret(req.headers['x-neko-device'], d.proof)
      )
        deny(401, '访问已撤销或到期，请重新配对')
    }
    check()
    return { d: required(d, 'device'), id, check }
  }

  return { join, authenticate }
}
