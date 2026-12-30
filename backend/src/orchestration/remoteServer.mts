import { readFile } from 'node:fs/promises'
import { phoneApprovalWaitMs } from '../../../packages/protocol/index.mts'
import { errorInfo } from '../errorInfo.mts'
import { required } from '../required.mts'
import { portraitReader } from './mobilePortraits.mts'
import type { phoneAuthentication } from './remoteAuth.mts'
import { type ApprovedDevice, deny, type GateOptions, type Link, type PhoneInput } from './remoteSession.mts'

const cache = new Map()

const portrait = portraitReader()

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
    const source = new URL('../../../frontend/scripts/phoneAssets.mts', import.meta.url)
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
  ['/phone.js', ['phone.js', 'text/javascript']],
])

export const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; manifest-src 'self'; worker-src 'self'; img-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
}

async function readJson(req: import('node:http').IncomingMessage) {
  if (
    !/^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i.test(
      req.headers['content-type']?.trim() ?? ''
    )
  )
    deny(415, '仅支持 UTF-8 JSON')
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

export function phoneServer(
  {
    active,
    remove,
    expire,
    closed,
    trusted,
    chat,
    perform,
  }: {
    active: () => Link | null
    remove: (link: Link, id: string) => void
    expire: () => void
  } & Pick<GateOptions, 'trusted' | 'chat' | 'perform'> & { closed: () => boolean },
  { authenticate, join }: ReturnType<typeof phoneAuthentication>
) {
  async function deviceRequest(
    link: Link,
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    input: PhoneInput,
    send: (status: number, body: unknown) => void
  ) {
    const { d, id, check } = authenticate(link, req)
    if (req.url === '/leave') {
      remove(link, id)
      if (d.identity) await required(trusted, 'trusted').forget(d.identity)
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
      if (req.url === '/approve' && approved.rights.approve) {
        // Extend this response only, after origin, proof and payload validation.
        // Do not carry an approval's idle window over to another request.
        res.shouldKeepAlive = false
        res.setTimeout(phoneApprovalWaitMs + 5000)
      }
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
      if (link !== active() || req.headers.host !== link.host) deny(403, '地址无效')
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
      if (link !== active()) deny(401, '共享已结束')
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
  async function listen(server: import('node:https').Server, link: Link) {
    const { stable, address } = link
    // Windows may reserve 52147 for virtual networking. Never alter OS
    // reservations. A different fixed origin requires a fresh pairing.
    const ports = stable ? [52147, 42147] : [0]
    const preferred = stable ? await trusted?.preferredPort(link, address, ports) : undefined
    if (preferred) ports.sort((a, b) => Number(b === preferred) - Number(a === preferred))
    if (closed()) return
    for (const port of ports) {
      try {
        await new Promise<void>((ok, fail) => {
          const listening = () => {
            server.off('error', error)
            ok()
          }
          const error = (cause: Error) => {
            server.off('listening', listening)
            fail(cause)
          }
          server.once('error', error)
          server.once('listening', listening)
          server.listen(port, address)
        })
        break
      } catch (error) {
        if (!stable || !['EACCES', 'EADDRINUSE'].includes(String(errorInfo(error).code))) throw error
        if (port === ports.at(-1)) throw Error('手机固定端口均不可用。请检查端口占用或取消固定地址。')
      }
    }
    return true
  }

  return { serve, listen }
}
