import type { PhoneRequest, PhoneRights, PhoneStatus } from '../../../frontend/src/types/phone.js'
import { required } from '../required.mjs'
import type { mobileChannels } from './mobileChannels.mjs'
import type { trustedPhones } from './trustedPhones.mjs'
export type ApprovedDevice = Device & { rights: PhoneRights }
export type PhoneOptions = {
  tls: (
    address: string,
    stable: boolean
  ) => Promise<{ key: string | Buffer; cert: string | Buffer; fingerprint: string; caFingerprint?: string }>
  trusted?: ReturnType<typeof trustedPhones>
  exportCertificate?: () => unknown
  addresses?: () => { address: string; name: string }[]
  now?: () => number
}
export type PhoneInput = {
  id: string
  revision: string
  nonce: string
  command: string
  updatedAt: string
  note: string
  gate: string
  version: unknown
  digest: string
  decision: string
  channelId?: string
}
type GateOptions = PhoneOptions & {
  describe: (task: string | undefined, channels: string[]) => Promise<{ title: string }>
  perform?: (device: ApprovedDevice, url: string, input: PhoneInput, check: () => void) => Promise<unknown>
  members: () => { id: string; name: string }[]
  chat?: ReturnType<typeof mobileChannels>
}

import { randomBytes, randomInt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { networkInterfaces } from 'node:os'
import { errorInfo } from '../errorInfo.mjs'
import { sameSecret } from '../runtimeSafety.mjs'
import { tcpPort } from '../tcpPort.mjs'
import { portraitReader } from './mobilePortraits.mjs'

const cache = new Map()
const portrait = portraitReader()

const minute = 60000
const secret = () => randomBytes(32).toString('base64url')
const pin = () => String(randomInt(100000, 1000000))
async function sendPortrait(route: string, res: import('node:http').ServerResponse) {
  const bytes = await portrait(route)
  if (!bytes) deny(404, '没有此头像')
  res.writeHead(200, {
    ...headers,
    'Content-Type': 'image/webp',
    'Content-Length': bytes.length,
    'Cache-Control': 'private, max-age=3600',
  })
  return res.end(bytes)
}
async function readMobileAsset(name: string) {
  try {
    return await readFile(new URL(`../../../frontend/dist/phone/${name}`, import.meta.url))
  } catch (error) {
    if (errorInfo(error).code !== 'ENOENT') throw error
    // A checkout can run the backend tests before its first desktop build.
    // The development builder is absent from the packaged runtime.
    const source = new URL('../../../frontend/scripts/phoneAssets.mjs', import.meta.url)
    const { phoneAsset } = await import(source.href)
    return phoneAsset(name)
  }
}
const assets = new Map([
  ['/', ['phone.html', 'text/html']],
  ['/phone.css', ['phone.css', 'text/css']],
  ['/phone.webmanifest', ['phone.webmanifest', 'application/manifest+json']],
  ['/phone.svg', ['phone.svg', 'image/svg+xml']],
  ['/phone.sw.js', ['phone.sw.js', 'text/javascript']],
  ['/phoneTask.js', ['phoneTask.js', 'text/javascript']],
  ['/phoneChat.js', ['phoneChat.js', 'text/javascript']],
  ['/phoneStream.js', ['phoneStream.js', 'text/javascript']],
  ['/phone.js', ['phone.js', 'text/javascript']],
])
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; manifest-src 'self'; worker-src 'self'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
}
export function deny(status: number, message: string): never {
  throw Object.assign(Error(message), { remoteStatus: status })
}

function localAddresses() {
  return Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    required(list, 'list').flatMap(({ family, address, internal }) => {
      const [a, b] = address.split('.').map(Number)
      return family === 'IPv4' &&
        !internal &&
        (a === 10 ||
          (a === 192 && b === 168) ||
          (a === 172 && b >= 16 && b <= 31) ||
          (a === 100 && b >= 64 && b <= 127))
        ? [{ name, address }]
        : []
    })
  )
}

async function readJson(req: import('node:http').IncomingMessage) {
  if (req.headers['content-type'] !== 'application/json') deny(415, '仅支持 JSON')
  const parts = []
  let size = 0
  for await (const buf of req) {
    size += buf.length
    if (size > 160000) deny(413, '请求太长')
    parts.push(buf)
  }
  try {
    const data = JSON.parse(Buffer.concat(parts).toString('utf8'))
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch {}
  deny(400, '无效请求')
}

export type Device = {
  id: string
  identity?: string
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
  handoffs?: ReturnType<typeof import('./mobileHandoff.mjs').createMobileHandoffs>
}
type Link = {
  devices: Map<string, Device>
  until: number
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

// This listener never forwards a URL, request body or credentials to the desktop HTTP server.
export function remoteGate({
  tls,
  trusted = undefined,
  exportCertificate = undefined,
  addresses = localAddresses,
  now = Date.now,
  describe,
  perform,
  members,
  chat = undefined,
}: GateOptions) {
  let active: Link | null,
    starting = false,
    closed = false,
    cooldown = 0
  const attempts = new Map()
  function remove(link: Link, id: string) {
    const device = link.devices.get(id)
    if (!device) return
    link.devices.delete(id)
    for (const stream of device.streams) stream.close()
    chat?.cancelAll(device)
  }
  function invalidate(device: Device) {
    for (const stream of device.streams) stream.sync()
  }
  function stop() {
    const link = active
    active = null
    if (!link) return
    clearInterval(link.timer)
    link.unwatch?.()
    for (const id of link.devices.keys()) remove(link, id)
    required(link.server, 'link.server').close()
    required(link.server, 'link.server').closeAllConnections()
    for (const socket of link.sockets) socket.destroy()
  }
  function expire() {
    if (!active) return
    if (now() >= active.until) return stop()
    for (const d of active.devices.values()) if (now() >= d.until) remove(active, d.id)
    if (now() >= required(active.pinUntil, 'active.pinUntil')) active.code = null
  }
  function issue() {
    if (now() < cooldown) deny(429, '请等待冷却结束')
    if (required(active, 'active').devices.size >= 4) deny(409, '最多同时连接四台设备')
    required(active, 'active').code = pin()
    required(active, 'active').pinUntil = Math.min(required(active, 'active').until, now() + 3 * minute)
  }
  async function join(
    link: Link,
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    input: { challenge: string; key: string; signature: string; code: string }
  ) {
    if (link.devices.size >= 4) deny(409, '已达到设备上限')
    if (link.stable && input.challenge) {
      const identity = await required(trusted, 'trusted').authenticate(
        link,
        required(req.socket.remoteAddress, 'remoteAddress'),
        input
      )
      if (!identity || active !== link || link.devices.size >= 4) deny(403, '请重新配对')
      if ([...link.devices.values()].some((item) => item.identity === identity))
        deny(409, '此手机已在当前共享中连接')
      return issueSession(link, req, res, input, identity)
    }
    const ip = required(req.socket.remoteAddress, 'remoteAddress')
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
        cooldown = bucket.until
        deny(429, '请在此设备上等待 60 秒')
      }
      deny(403, '配对码不正确')
    }
    attempts.delete(ip)
    cooldown = 0
    link.code = null
    return issueSession(link, req, res, input)
  }
  function issueSession(
    link: Link,
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    input: { key: string },
    identity?: string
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
      Object.assign(device, { key: input.key })
    if (identity)
      Object.assign(device, {
        identity,
        check: undefined,
        until: link.until,
        rights: { chat: false, approve: false, write: false, amend: false, member: null },
      })
    link.devices.set(id, device)
    res.setHeader(
      'Set-Cookie',
      link.cookie +
        '=' +
        id +
        '.' +
        device.cookie +
        '; Path=/; Max-Age=' +
        Math.ceil((link.until - now()) / 1000) +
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
        link !== active ||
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
  async function deviceRequest(
    link: Link,
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    input: PhoneInput,
    send: (status: number, body: unknown) => void
  ) {
    const { d, id, check } = authenticate(link, req)
    if (req.url === '/leave') {
      if (d.identity) await required(trusted, 'trusted').forget(d.identity)
      remove(link, id)
      return send(200, { left: true })
    }
    if (!d.rights) {
      if (req.url !== '/sync') deny(403, '请先在桌面确认配对')
      return send(200, { check: d.check })
    }
    const approved = d as ApprovedDevice
    if (req.url === '/events') {
      if (!chat) deny(404, '不支持此操作')
      return chat.events(approved, input, check, req.headers['last-event-id'], res, headers)
    }
    if (!perform || !req.url) deny(404, '不支持此操作')
    if (req.url === '/sync') {
      const data = await perform(approved, req.url, input, check)
      check()
      return send(200, data)
    }
    if (d.busy) deny(409, '正在处理上一项操作')
    d.busy = true
    try {
      const result = await perform(approved, req.url, input, check)
      check()
      send(200, result)
    } finally {
      d.busy = false
    }
  }
  async function serve(
    link: Link,
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse
  ) {
    function send(status: number, body: unknown, type = 'application/json') {
      res.writeHead(status, { ...headers, 'Content-Type': `${type}; charset=utf-8` })
      res.end(type === 'application/json' ? JSON.stringify(body) : body)
    }
    try {
      expire()
      if (link !== active || req.headers.host !== link.host) deny(403, '地址无效')
      const route = req.url ?? ''
      async function sendAsset() {
        const [name, type] = required(assets.get(route), 'asset')
        if (!cache.has(name)) cache.set(name, await readMobileAsset(name))
        return send(200, cache.get(name), type)
      }
      if (req.method === 'GET' && assets.has(route)) {
        return await sendAsset()
      }
      if (req.method === 'GET' && route.startsWith('/portraits/')) return await sendPortrait(route, res)
      if (
        req.method !== 'POST' ||
        ![
          '/events',
          '/message',
          '/cancel',
          '/pair',
          '/challenge',
          '/sync',
          '/approve',
          '/request',
          '/amend',
          '/leave',
        ].includes(route)
      )
        deny(404, '没有此操作')
      if (req.headers.origin !== link.url) deny(403, '请从配对页面访问')
      const input = await readJson(req)
      expire()
      if (link !== active) deny(401, '共享已结束')
      if (req.url === '/challenge') {
        if (!link.stable) deny(404, '未启用已配对设备')
        return send(200, {
          challenge: required(trusted, 'trusted').challenge(
            link,
            required(req.socket.remoteAddress, 'remoteAddress')
          ),
        })
      }
      if (req.url === '/pair') return send(200, await join(link, req, res, input))
      return await deviceRequest(link, req, res, input, send)
    } catch (err) {
      if (res.headersSent) return res.destroy()
      send(errorInfo(err).remoteStatus || 500, {
        error: errorInfo(err).remoteStatus ? errorInfo(err).message : '暂时无法完成，请在电脑上查看任务',
      })
    }
  }
  async function start({
    address,
    task,
    hours,
    channels = [],
    remember = false,
  }: Extract<PhoneRequest, { action: 'start' }>) {
    if (closed || active || starting) throw Error('已有共享会话')
    if (!addresses().some((a) => a.address === address) || ![1, 4, 8].includes(hours))
      throw Error('请选择局域网网卡和有效期')
    if (now() < cooldown) throw Error('请等待冷却结束')
    if (
      !Array.isArray(channels) ||
      channels.length > 16 ||
      new Set(channels).size !== channels.length ||
      channels.some((id) => typeof id !== 'string' || !id) ||
      (!task && !channels.length) ||
      (task != null && typeof task !== 'string')
    )
      throw Error('请选择具体任务或最多 16 个会话')
    const { title } = await describe(task, channels)
    if (closed || active || starting) throw Error('无法启动共享')
    starting = true
    try {
      const stable = !!trusted && remember === true
      const { key, cert, fingerprint, caFingerprint } = await tls(address, stable)
      if (closed) return
      const link: Link = {
        task,
        channels: [...channels],
        title,
        fingerprint,
        stable,
        caFingerprint,
        until: now() + hours * 60 * minute,
        devices: new Map(),
        cookie: `__Host-neko-${randomBytes(6).toString('hex')}`,
        sockets: new Set(),
      }
      link.server = createServer(
        { key, cert, minVersion: 'TLSv1.2', requestTimeout: 15000, headersTimeout: 10000 },
        (req, res) => void serve(link, req, res)
      )
      const server = link.server
      server.maxConnections = 32
      server.setTimeout(20000, (socket) => socket.destroy())
      server.on('connection', (s) => {
        link.sockets.add(s)
        s.on('close', () => link.sockets.delete(s))
      })
      await new Promise((ok, fail) => {
        server.once('error', fail)
        server.listen(stable ? 52147 : 0, address, () => ok(undefined))
      })
      if (closed) {
        server.close()
        return
      }
      link.host = `${address}:${tcpPort(server)}`
      link.url = `https://${link.host}`
      active = link
      link.unwatch = chat?.watch((channelId?: string) => {
        if (channelId && !link.channels.includes(channelId)) return
        if (!channelId && !chat.valid(link)) return stop()
        for (const device of link.devices.values()) invalidate(device)
      })
      if (chat && !chat.valid(link)) {
        stop()
        throw Error('共享范围已变化，请重新选择')
      }
      issue()
      link.timer = setInterval(expire, 1000)
      link.timer.unref()
    } finally {
      starting = false
    }
  }
  async function allow(input: Extract<PhoneRequest, { action: 'allow' }>) {
    const { id } = input
    const link = required(active, 'active'),
      d = link.devices.get(id)
    if (
      !d ||
      active !== link ||
      !link.devices.has(id) ||
      d.rights ||
      !d.check ||
      !sameSecret(input.check, d.check)
    )
      throw Error('配对请求已失效')
    if (input.member && (!link.task || !members().some((a) => a.id === input.member)))
      throw Error('请选择可用的文字成员')
    if (input.remember === true && link.stable && d.key) {
      const identity = await required(trusted, 'trusted').remember(link, d.key)
      if (active !== link || !link.devices.has(id) || d.rights || now() >= d.until) {
        await required(trusted, 'trusted').forget(identity)
        throw Error('手机授权已过期')
      }
      d.identity = identity
    }
    const canChat = link.channels.length > 0 && input.chat === true
    if (canChat) d.handoffs = chat?.handoffs?.()
    d.rights = {
      chat: canChat,
      approve: !!link.task && input.approve === true,
      write: !!link.task && input.approve === true && input.write === true,
      amend: !!link.task && input.amend === true,
      member: input.member || null,
    }
    d.until = link.until
    delete d.check
  }
  async function forgetDevices() {
    await required(trusted, 'trusted').forget()
    const link = active
    if (!link) return
    for (const device of link.devices.values()) if (device.identity) remove(link, device.id)
  }
  async function changeSharing(input: PhoneRequest) {
    expire()
    const { action } = input
    if (action === 'status') return
    if (action === 'exportCertificate' && exportCertificate) return exportCertificate()
    if (action === 'forgetPhones' && trusted) return forgetDevices()
    if (action === 'start') return start(input)
    if (action === 'stop') return stop()
    if (!active) throw Error('共享已结束')
    if (action === 'renew') return issue()
    if (action === 'allow') return allow(input)
    if (action !== 'revoke') throw Error('未知配对操作')
    const { id } = input
    const identity = active.devices.get(id)?.identity
    remove(active, id)
    if (identity) await required(trusted, 'trusted').forget(identity)
  }

  async function desktop(input: PhoneRequest): Promise<PhoneStatus> {
    await changeSharing(input)
    const availableChannels = await chat?.available()
    const pairing = trusted ? { persistent: true, remembered: await trusted.count().catch(() => 0) } : {}
    const link = active
    if (!link) return { addresses: addresses(), cooldown, availableChannels, ...pairing }
    const { task, title, until, url, code, pinUntil, fingerprint } = link
    return {
      task,
      channels: [...link.channels],
      availableChannels,
      title,
      until,
      url,
      code,
      pinUntil,
      fingerprint,
      cooldown,
      members: members(),
      ...pairing,
      ...(link.stable && { caFingerprint: link.caFingerprint }),
      devices: [...link.devices.values()].map(({ id, check, ip, until, rights, key, identity }) => ({
        ...(key && { canRemember: true }),
        ...(identity && { remembered: true }),
        id,
        check,
        ip,
        until,
        rights,
      })),
    }
  }
  return {
    desktop,
    close() {
      closed = true
      stop()
    },
    changed(id: string) {
      if (active)
        for (const device of active.devices.values()) if (device.ids.includes(id)) invalidate(device)
    },
  }
}
