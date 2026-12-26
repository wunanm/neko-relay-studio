import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { createServer as httpServer } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { homedir, networkInterfaces } from 'node:os'
import path from 'node:path'
import { createRelayServer } from './server.mjs'

const digest = (value: string) => createHash('sha256').update(value).digest()

export function workerAddress(
  env: NodeJS.ProcessEnv,
  interfaces: Record<string, { address: string; internal: boolean }[] | undefined> = networkInterfaces()
) {
  const addr = env.NEKO_WORKER_ADDRESS || '127.0.0.1'
  if (addr === '127.0.0.1' || addr === '::1') return { host: addr }
  const ok = Object.entries(interfaces).some(
    ([name, rows]) =>
      /^tailscale/i.test(name) &&
      rows?.some(
        (row) =>
          row.address === addr &&
          !row.internal &&
          /^100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(addr)
      )
  )
  if (!ok || !/^[a-z0-9][a-z0-9.-]*\.ts\.net$/i.test(env.NEKO_WORKER_DNS ?? ''))
    throw Error('仅可选择本机回环，或指定带 HTTPS 域名的 Tailscale 接口。')
  return { host: addr, dns: env.NEKO_WORKER_DNS }
}

export async function startWorker({
  env = process.env,
  orchestration = {},
  dataDir,
}: {
  env?: NodeJS.ProcessEnv
  orchestration?: object
  dataDir?: string
} = {}) {
  const { host, dns } = workerAddress(env)
  const token = env.NEKO_WORKER_TOKEN
  if (!/^[a-zA-Z0-9_-]{32,180}$/.test(token ?? ''))
    throw Error('请先为工作机设置独立的 NEKO_WORKER_TOKEN，至少 32 个随机字符。')
  const expected = digest(`Basic ${Buffer.from(`neko:${token}`).toString('base64')}`)

  if (dns && (!env.NEKO_WORKER_CERT || !env.NEKO_WORKER_KEY)) throw Error('缺少工作机 HTTPS 证书或密钥。')
  const tls: import('node:https').ServerOptions | null = dns
    ? {
        cert: await readFile(env.NEKO_WORKER_CERT ?? ''),
        key: await readFile(env.NEKO_WORKER_KEY ?? ''),
        minVersion: 'TLSv1.2',
      }
    : null
  const home = dataDir || env.NEKO_WORKER_HOME || path.join(homedir(), '.local', 'share', 'neko-worker')
  if (!path.isAbsolute(home) || home === path.parse(home).root)
    throw Error('工作机数据目录必须是独立的绝对路径。')
  await mkdir(home, { recursive: true, mode: 0o700 })
  const gate = {
    listen: (handler: import('node:http').RequestListener) =>
      tls ? httpsServer(tls, handler) : httpServer(handler),
    authorize(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) {
      const deny = (status: number, reason: string) => {
        if (status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="Neko Worker", charset="UTF-8"')
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(JSON.stringify({ error: reason }))
        return false
      }
      const authority = req.headers.host
      if (!authority || /[\\/@#?\s]/.test(authority)) return deny(403, '地址无效')
      const origin = (tls ? 'https://' : 'http://') + authority
      let hostname: string
      try {
        hostname = new URL(origin).hostname
      } catch {
        return deny(403, '地址无效')
      }
      if (dns ? hostname !== dns : !['localhost', '127.0.0.1', '[::1]'].includes(hostname))
        return deny(403, '地址无效')
      if (
        (req.headers.origin && req.headers.origin !== origin) ||
        ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'] ?? '')
      )
        return deny(403, '请从当前工作机访问')
      if (!timingSafeEqual(expected, digest(req.headers.authorization ?? '')))
        return deny(401, '工作机身份校验失败')
      const pathname = new URL(req.url ?? '/', origin).pathname.replace(/\/+$/, '')
      if (pathname.startsWith('/api')) {
        const core = pathname.startsWith('/api/orchestration/') && !pathname.endsWith('/git')
        const read =
          req.method === 'GET' &&
          /^\/api\/(?:health|models|events|extensions|tasks(?:\/[^/]+(?:\/(?:diff|logs|file|tree))?)?)$/.test(
            pathname
          )
        if (!core && !read) return deny(403, '工作机仅开放编排和只读工作台接口')
      }
      res.setHeader('X-Frame-Options', 'DENY')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      return true
    },
  }
  // The worker never supplies desktop-only approval credentials or a PTY.
  return createRelayServer({
    host,
    port: Number(env.NEKO_WORKER_PORT ?? 3456),
    dataFile: path.join(home, 'tasks.json'),
    seedDemo: false,
    env,
    orchestration,
    worker: gate,
  })
}
if (import.meta.main) {
  // Keep worker and notification credentials out of inherited CLI environments.
  const env = { ...process.env }
  for (const key of ['NEKO_WORKER_TOKEN', 'NEKO_WEBHOOKS', 'NEKO_WORKER_KEY']) delete process.env[key]
  startWorker({ env })
    .then((server) => {
      const bound = server.address()
      if (!bound || typeof bound === 'string') throw Error('工作机 TCP 服务未就绪。')
      const { address, port } = bound
      console.log('Neko worker', address, port, '· 关闭浏览器不会停止任务')
      let closing = false
      const stop = async () => {
        if (!closing) {
          closing = true
          await server.shutdown()
        }
      }
      process.on('SIGTERM', stop)
      process.on('SIGINT', stop)
    })
    .catch((error) => {
      console.error(error.message)
      process.exitCode = 1
    })
}
