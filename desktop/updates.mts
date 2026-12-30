import { execFile, spawn } from 'node:child_process'
import { createPublicKey, verify } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { childEnv } from '../backend/src/runtimeSafety.mts'
import { readRuntime, runtimeLimit } from './portableRuntime.mts'
import { exists, sha, writeJson } from './profileStore.mts'

export type ReleaseConfig = {
  mode: string
  platform?: string
  publicKey: string
  publisher?: string
  runtimeFormat?: number
  feed?: string
}
export type Release = Omit<ReleaseConfig, 'publicKey'> & {
  version: string
  name: string
  sha256: string
  size: number
  runtimeSha256?: string
  executableSha256?: string
}
const winps = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe'
)
const psArgs = (code: string) => ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', code]
const semver = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
export const compare = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })
export function artifactName(platform: string, version: string) {
  if (platform === 'win32-x64' || platform === 'win32-arm64')
    return `Neko-Relay-Studio-${version}-win-${platform.slice(6)}.exe`
  if (/^(?:linux|darwin)-(?:x64|arm64)$/.test(platform))
    return `Neko-Relay-Studio-${version}-${platform}${platform.startsWith('linux-') ? '.deb' : '.dmg'}`
  throw Error('平台或架构不支持。')
}
export function parseManifest(
  raw: { payload?: unknown; signature?: unknown },
  config: ReleaseConfig | undefined
): Release {
  if (!config?.publicKey || !['release', 'test'].includes(config.mode))
    throw Error('当前构建没有固定更新公钥。')
  const key = createPublicKey({ key: Buffer.from(config.publicKey, 'base64'), format: 'der', type: 'spki' })
  const { payload, signature } = raw
  if (
    typeof payload !== 'string' ||
    typeof signature !== 'string' ||
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))
  )
    throw Error('更新清单签名无效。')
  const r = JSON.parse(payload)
  if (
    r.product !== 'neko-relay-studio' ||
    r.mode !== config.mode ||
    r.platform !== (config?.platform ?? 'win32-x64') ||
    !semver.test(r.version) ||
    r.name !== artifactName(r.platform, r.version) ||
    !/^[0-9a-f]{64}$/.test(r.sha256) ||
    !Number.isSafeInteger(r.size) ||
    r.size <= 0 ||
    r.size > 750 * 1024 * 1024
  )
    throw Error('安装包与当前产品、平台或发布通道不符。')
  if (Object.hasOwn(r, 'runtimeSha256') || Object.hasOwn(r, 'executableSha256')) {
    if (
      !/^(linux|darwin)-(x64|arm64)$/.test(r.platform) ||
      ![r.runtimeSha256, r.executableSha256].every(
        (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
      )
    )
      throw Error('运行时校验字段不完整。')
  }
  if (r.mode === 'release' && (r.platform === 'win32-x64' || r.platform === 'win32-arm64')) {
    if (!/^[A-F0-9]{40}$/.test(config.publisher ?? '')) throw Error('此版本缺少受信任的发布者指纹。')
    r.publisher = config.publisher
  }
  return r
}
function trustedAddress(url: URL) {
  const host = url.hostname.replace(/\.$/, '')
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    host.includes('.') &&
    !isIP(host) &&
    !/(^|\.)(localhost|local|internal|lan|home|arpa)$/i.test(host)
  )
}
export function redirectAddress(source: string, location: string | null) {
  if (!location) throw Error('更新服务返回无效跳转。')
  const from = new URL(source),
    next = new URL(location, from)
  const github =
    from.hostname === 'github.com' &&
    [
      'objects.githubusercontent.com',
      'release-assets.githubusercontent.com',
      'github-releases.githubusercontent.com',
    ].includes(next.hostname)
  if (!trustedAddress(from) || !trustedAddress(next) || (next.origin !== from.origin && !github))
    throw Error('更新服务返回无效跳转。')
  return next.href
}
export function feedAddress(value: string) {
  const url = new URL(value)
  if (!trustedAddress(url) || url.search || url.hash || !url.pathname.endsWith('.json'))
    throw Error('请填写公共域名的 HTTPS 更新清单地址，使用默认端口且不含账号、参数或片段。')
  return url.href
}
async function remote(url: string, timeout: number) {
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
      credentials: 'omit',
    })
    if (res.ok) return res
    await res.body?.cancel()
    if (res.status < 300 || res.status >= 400 || !res.headers.has('location'))
      throw Error(`更新服务返回 HTTP ${res.status}`)
    url = redirectAddress(url, res.headers.get('location'))
  }
  throw Error('更新地址跳转过多。')
}
async function manifest(location: string) {
  const chunks = []
  let size = 0
  const stream = location.startsWith('https:')
    ? (await remote(feedAddress(location), 15000)).body
    : createReadStream(location)
  if (!stream) throw Error('更新服务返回空清单。')
  for await (const chunk of stream) {
    size += chunk.length
    if (size > 16384) throw Error('清单大小异常。')
    chunks.push(chunk)
  }
  return JSON.parse(
    Buffer.concat(chunks)
      .toString('utf8')
      .replace(/^\uFEFF/, '')
  )
}
export async function checkSetup(file: string, release: Release) {
  if ((await stat(file)).size !== release.size || (await sha(file)) !== release.sha256)
    throw Error('安装包校验失败，已阻止运行。')
  if (release.mode === 'release') {
    if (release.platform !== 'win32-x64' && release.platform !== 'win32-arm64')
      throw Error('该平台尚未开放正式签名更新。')
    if (!/^[A-F0-9]{40}$/.test(release.publisher ?? '')) throw Error('未固定 Windows 发布者。')
    const code =
      "$ErrorActionPreference='Stop';$s=Get-AuthenticodeSignature -LiteralPath $env:NEKO_SETUP;if($s.Status -ne 'Valid' -or $s.SignerCertificate.Thumbprint -ne $env:NEKO_PUBLISHER){exit 1}"
    try {
      await promisify(execFile)(winps, psArgs(code), {
        windowsHide: true,
        env: { ...childEnv(), NEKO_SETUP: file, NEKO_PUBLISHER: release.publisher },
        timeout: 60000,
      })
    } catch {
      throw Error('Windows 无法确认安装程序的发布者签名。')
    }
  }
}

// A scanner can hold a newly created installer open for a few seconds. Only
// retry the local directory rename. Never re-fetch a package or run an installer.

export async function publishPackage(
  temp: string,
  destination: string,
  move = rename,
  pause: (ms: number) => Promise<void> = delay
) {
  const delays = [50, 100, 200, 400, 800, 1600, 2400]
  for (let attempt = 0; ; attempt++) {
    try {
      await move(temp, destination)
      return true
    } catch (error) {
      if (
        !error ||
        typeof error !== 'object' ||
        !('code' in error) ||
        typeof error.code !== 'string' ||
        !['EPERM', 'EACCES', 'EBUSY', 'EEXIST', 'ENOTEMPTY'].includes(error.code)
      )
        throw error
      if (await exists(destination)) return false
      if (attempt === delays.length || error.code === 'EEXIST' || error.code === 'ENOTEMPTY') throw error
      await pause(delays[attempt])
    }
  }
}

export function updateStore({
  root,
  config,
  version,
  origin,
}: {
  root: string
  config?: ReleaseConfig
  version: string
  origin?: string
}) {
  const dir = path.join(root, 'packages')
  const location = (r: Release) => path.join(dir, r.sha256, r.name)
  async function load(source: string) {
    const raw = await manifest(source)
    return { source, raw, release: parseManifest(raw, config) }
  }
  async function stage(candidate: Awaited<ReturnType<typeof load>>) {
    const { source, raw } = candidate
    const r = parseManifest(raw, config)
    const file = location(r)
    async function cached() {
      await checkSetup(file, r)
      const saved = await load(`${file}.update.json`)
      if (
        saved.release.name !== r.name ||
        saved.release.sha256 !== r.sha256 ||
        saved.release.size !== r.size ||
        saved.release.runtimeSha256 !== r.runtimeSha256 ||
        saved.release.executableSha256 !== r.executableSha256
      )
        throw Error('缓存的安装包与更新清单不一致。')
      if (r.runtimeSha256) readRuntime(`${file}.runtime.json`, config, r.version, r.runtimeSha256)
      return file
    }
    if (await exists(file)) return cached()
    await mkdir(dir, { recursive: true })
    const temp = await mkdtemp(path.join(dir, 'download-'))
    let moved = false
    try {
      const target = path.join(temp, r.name)
      await transfer(source, r.name, target, r.size)
      await checkSetup(target, r)
      if (r.runtimeSha256) {
        const sidecar = `${target}.runtime.json`
        await transfer(source, `${r.name}.runtime.json`, sidecar, runtimeLimit)
        readRuntime(sidecar, config, r.version, r.runtimeSha256)
      }
      await writeJson(`${target}.update.json`, raw)
      moved = await publishPackage(temp, path.dirname(file))
      // Another instance may have published the same digest. Verify the winner.
      if (!moved) return await cached()
    } finally {
      if (!moved) await rm(temp, { force: true, recursive: true, maxRetries: 5 })
    }
    return file
  }
  async function previous(installed: string | undefined) {
    // Some system installers give us no path to the original package. A digest
    // recorded at a successful switch can only address this private cache.
    if (typeof installed === 'string' && /^[0-9a-f]{64}$/.test(installed)) {
      const name = artifactName(config?.platform ?? 'win32-x64', version)
      const source = path.join(dir, installed, `${name}.update.json`)
      if (await exists(source)) {
        const candidate = await load(source)
        if (candidate.release.version === version && candidate.release.sha256 === installed) {
          await checkSetup(location(candidate.release), candidate.release)
          return source
        }
      }
    }
    if (!origin || !path.isAbsolute(origin) || origin.startsWith('\\\\')) return
    const candidate = await load(`${origin}.update.json`)
    if (candidate.release.version !== version || path.basename(origin) !== candidate.release.name) return
    await stage(candidate)
    return `${location(candidate.release)}.update.json`
  }
  return { load, stage, previous, location }
}
async function transfer(source: string, name: string, target: string, limit: number) {
  const stream = source.startsWith('https:')
    ? (await remote(new URL(name, source).href, 300000)).body
    : createReadStream(path.join(path.dirname(source), name))
  if (!stream) throw Error('更新服务返回空安装包。')
  await pipeline(
    stream,
    async function* (chunks: AsyncIterable<Uint8Array>) {
      let bytes = 0
      for await (const chunk of chunks) {
        bytes += chunk.length
        if (bytes > limit) throw Error('安装包超过已签名的长度。')
        yield chunk
      }
    },
    createWriteStream(target, { flags: 'wx' })
  )
}

// Inno Setup starts the new executable after a successful update. No shell is involved.
export async function installOnExit(file: string, release: Release, exe: string) {
  await checkSetup(file, release)
  if (release.platform !== `${process.platform}-${process.arch}`) throw Error('更新包与本机架构不符。')
  if (process.platform !== 'win32') {
    // Hand off installation to the OS under the current account, with its
    // own consent dialog. Never start a privileged shell from the desktop.
    const open = process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open'
    await promisify(execFile)(open, [file], { timeout: 30000, cwd: path.dirname(file) })
    return
  }
  const child = spawn(file, ['/SILENT', '/NORESTART', '/SP-', '/NEKOLAUNCH=1', `/DIR=${path.dirname(exe)}`], {
    cwd: path.dirname(file),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  })
  await new Promise((ok, fail) => {
    child.once('error', fail)
    child.once('spawn', ok)
  })
  child.unref()
}
