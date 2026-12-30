import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { buildVersion } from '../../../productVersion.mts'
import { required } from '../../../required.mts'
import { childEnv } from '../../../runtimeSafety.mts'

let exhaustionResetSec = 0

type RateWindow = { usedPercent: number; windowDurationMins?: number; resetsAt?: number }
export type RateLimits = { primary?: RateWindow | null; secondary?: RateWindow | null } | null
export function windowsFor(rateLimits?: RateLimits) {
  return [rateLimits?.primary, rateLimits?.secondary].flatMap((w) =>
    w && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100
      ? [{ used: w.usedPercent, minutes: w.windowDurationMins, reset: w.resetsAt }]
      : []
  )
}

export function resolveCodexCommand() {
  if (process.platform !== 'win32') {
    return { command: 'codex', prefixArgs: [] }
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  const archDir = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
  const pkgArch = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64'
  const candidates = [
    path.join(
      appData,
      'npm',
      'node_modules',
      '@openai',
      'codex',
      'node_modules',
      '@openai',
      pkgArch,
      'vendor',
      archDir,
      'bin',
      'codex.exe'
    ),
    path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'vendor', archDir, 'bin', 'codex.exe'),
    path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'vendor', archDir, 'codex', 'codex.exe'),
  ]
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, 'codex.exe'))
  }
  for (const file of candidates) {
    if (existsSync(file)) return { command: file, prefixArgs: [] }
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const cmdFile = path.join(dir, 'codex.cmd')
    if (existsSync(cmdFile)) {
      return { command: 'cmd.exe', prefixArgs: ['/d', '/s', '/c', cmdFile] }
    }
  }
  return { command: 'codex.exe', prefixArgs: [] }
}

let cachedSysProxy = { at: 0, url: '' }

function detectWindowsSystemProxy(): Promise<string> {
  if (process.platform !== 'win32') return Promise.resolve('')
  if (Date.now() - cachedSysProxy.at < 30_000) return Promise.resolve(cachedSysProxy.url)
  return new Promise<string>((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { windowsHide: true, timeout: 1500 },
      (err, stdout) => {
        let url = ''
        if (!err && typeof stdout === 'string') {
          const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(stdout)
          const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)
          if (enabled && serverMatch?.[1]) {
            const raw = serverMatch[1].trim()
            const httpsPart =
              raw
                .split(';')
                .map((s) => s.trim())
                .find((s) => s.toLowerCase().startsWith('https='))
                ?.slice(6) ||
              raw
                .split(';')
                .map((s) => s.trim())
                .find((s) => s.toLowerCase().startsWith('http='))
                ?.slice(5) ||
              raw.split(';')[0].trim()
            if (httpsPart && /^[a-zA-Z0-9._:-]+$/.test(httpsPart.replace(/^https?:\/\//i, ''))) {
              url = /^https?:\/\//i.test(httpsPart) ? httpsPart : `http://${httpsPart}`
            }
          }
        }
        cachedSysProxy = { at: Date.now(), url }
        resolve(url)
      }
    )
  })
}

export async function codexLimits(port = 0, timeoutMs = 8000) {
  const explicitProxy = port ? `http://127.0.0.1:${port}` : ''
  const envProxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || ''
  const sysProxy = !explicitProxy && !envProxy ? await detectWindowsSystemProxy() : ''
  const proxy = explicitProxy || sysProxy
  const { command, prefixArgs } = resolveCodexCommand()

  return new Promise<{
    windows: ReturnType<typeof windowsFor>
    at: string
    planType?: string
    resetCredits?: number
  }>((resolve) => {
    let proc: import('node:child_process').ChildProcess
    try {
      proc = spawn(command, [...prefixArgs, 'app-server', '--listen', 'stdio://'], {
        cwd: os.tmpdir(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: proxy
          ? {
              ...childEnv('CODEX_HOME', 'OPENAI_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'),
              HTTPS_PROXY: proxy,
              HTTP_PROXY: proxy,
              NO_PROXY: 'localhost,127.0.0.1,::1',
            }
          : childEnv('CODEX_HOME', 'OPENAI_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'),
      })
    } catch {
      resolve({ windows: [], at: new Date().toISOString() })
      return
    }

    let done = false
    const end = (windows: ReturnType<typeof windowsFor> = [], extra = {}) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        required(proc.stdin, 'proc.stdin').end()
      } catch {}
      try {
        proc.kill()
      } catch {}
      resolve({ windows, at: new Date().toISOString(), ...extra })
    }
    const timer = setTimeout(() => end(), timeoutMs)
    proc.once('error', () => end())
    required(proc.stdin, 'proc.stdin').on('error', () => end())
    proc.once('close', () => end())
    const send = (m: unknown) => {
      try {
        required(proc.stdin, 'proc.stdin').write(`${JSON.stringify(m)}\n`)
      } catch {}
    }
    createInterface({ input: required(proc.stdout, 'proc.stdout') }).on('line', (line) => {
      if (done) return
      try {
        const msg = JSON.parse(line)
        if (msg.id === 1 && msg.result) {
          send({ method: 'initialized' })
          send({ id: 2, method: 'account/rateLimits/read', params: {} })
        } else if (msg.id === 2) {
          const rl = msg.result?.rateLimitsByLimitId?.codex ?? msg.result?.rateLimits
          const resetCredits = msg.result?.rateLimitResetCredits?.availableCount ?? 0
          end(windowsFor(rl), {
            planType: rl?.planType || undefined,
            resetCredits: Number.isFinite(resetCredits) ? resetCredits : 0,
          })
        } else if (msg.error) {
          end()
        }
      } catch {}
    })
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'neko', title: 'Neko', version: buildVersion } },
    })
  })
}

export function snapshotLine(line: string, now = Date.now()) {
  if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) return
  try {
    const { timestamp, payload } = JSON.parse(line),
      r = payload?.rate_limits
    if (
      payload?.type !== 'token_count' ||
      !r ||
      (r.limit_id && r.limit_id !== 'codex') ||
      !(Math.abs(now - Date.parse(timestamp)) < 86400000)
    )
      return
    const windows = [r.primary, r.secondary].flatMap((w) =>
      w?.resets_at > now / 1000 &&
      Number.isFinite(w.used_percent) &&
      w.used_percent >= 0 &&
      w.used_percent <= 100
        ? [{ used: w.used_percent, minutes: w.window_minutes, reset: w.resets_at }]
        : []
    )
    if (windows.length) return { windows, at: timestamp, source: '本机 Codex 会话快照（离线回退）' }
  } catch {}
}

function exhaustionLine(line: string, now = Date.now()) {
  if (!line.includes('usage_limit_exceeded') && !line.includes('usage_limit_reached')) return null
  try {
    const { timestamp } = JSON.parse(line)
    const ts = Date.parse(timestamp)
    return Number.isFinite(ts) && Math.abs(now - ts) < 86400000 ? ts : null
  } catch {
    return null
  }
}

async function sessionFiles(now: number) {
  const root = path.join(os.homedir(), '.codex', 'sessions')
  const files = []
  for (let i = -1; i <= 1; i++) {
    const dir = path.join(root, ...new Date(now + i * 86400000).toISOString().slice(0, 10).split('-'))
    for (const f of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!f.isFile() || !/^rollout-.*\.jsonl$/.test(f.name)) continue
      const file = path.join(dir, f.name)
      const meta = await stat(file).catch(() => null)
      if (meta && meta.mtimeMs > now - 86400000) files.push({ file, time: meta.mtimeMs })
    }
  }
  return files
}
export async function snapshot() {
  const now = Date.now()
  const files = await sessionFiles(now)
  let best: ReturnType<typeof snapshotLine>
  let latestExhaustedAt = 0
  for (const { file } of files.sort((a, b) => b.time - a.time).slice(0, 5)) {
    let fd: import('node:fs/promises').FileHandle | undefined
    try {
      fd = await open(file, 'r')
      const { size } = await fd.stat()
      const buf = Buffer.alloc(Math.min(524288, size))
      await fd.read(buf, 0, buf.length, size - buf.length)
      for (const line of buf.toString().split('\n').reverse()) {
        const ex = exhaustionLine(line, now)
        if (ex && ex > latestExhaustedAt) latestExhaustedAt = ex
        const s = snapshotLine(line, now)
        if (!s) continue
        if (!best || Date.parse(best.at) < Date.parse(s.at)) best = s
        break
      }
    } catch {
    } finally {
      await fd?.close()
    }
  }
  if (best) {
    const nowSec = now / 1000
    const snapTs = Date.parse(best.at)
    const hitLimitAfterSnap =
      (latestExhaustedAt > snapTs || exhaustionResetSec > nowSec) &&
      best.windows[0] &&
      best.windows[0].reset > nowSec
    if (hitLimitAfterSnap) {
      best.windows[0] = { ...best.windows[0], used: 100 }
      if (latestExhaustedAt > snapTs) {
        best.at = new Date(latestExhaustedAt).toISOString()
      }
    }
  }
  return best
}

export async function accountQuota(port: number) {
  const live = await codexLimits(port)
  if (live.windows.length) {
    if (live.windows[0]?.used >= 100) exhaustionResetSec = live.windows[0].reset || 0
    else exhaustionResetSec = 0
    return { ...live, source: 'Codex CLI 实时' }
  }
  return (await snapshot()) || live
}

export function remainingPercent(windows: unknown, nowSeconds = Date.now() / 1000) {
  if (!Array.isArray(windows)) return null
  let min = null
  for (const w of windows) {
    if (!w || typeof w !== 'object') continue
    const { used, reset } = w
    if (
      typeof used !== 'number' ||
      !Number.isFinite(used) ||
      used < 0 ||
      used > 100 ||
      typeof reset !== 'number' ||
      !Number.isFinite(reset) ||
      reset <= nowSeconds
    )
      continue
    const percent = 100 - used
    if (min === null || percent < min) min = percent
  }
  return min
}
