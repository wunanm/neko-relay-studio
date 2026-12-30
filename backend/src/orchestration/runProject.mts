import { required } from '../required.mts'
import type { JobState } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { tcpPort } from '../tcpPort.mts'
import { runSession } from './adapterLifecycle.mts'
import { stageDirectories } from './directoryOps.mts'
import { spawn, execFile } from 'node:child_process'
import { hostTools } from './hostTools.mts'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { browserResult, type BrowserRequest, type BrowserCapture } from './browserCases.mts'
import { projectTree, copyDependencies } from './projectScripts.mts'

type LiveConfig = JobState['project']['live']
type Script = LiveConfig['web']
type ToolPaths = ReturnType<ReturnType<typeof hostTools>['live']>
export type LiveBrowser = (
  params: BrowserRequest & { endpoints: { web: string; api?: string; route: string } }
) => BrowserCapture | Promise<BrowserCapture>
type LiveContext = {
  root: string
  options?: { protectedPaths?: string[] }
  state: JobState
  signal: AbortSignal
  browser: LiveBrowser
  progress?: (outcome: NonNullable<JobState['projectRun']>) => void
}
const windows = process.platform === 'win32'
const host = '127.0.0.1'
const now = () => new Date().toISOString()
const diagnostic = (message: string, retry = false) => Object.assign(Error(message), { retry })
const origin = (p: unknown) => `http://${host}:${p}`

function freePort(preferred: number) {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', () => reject(diagnostic(`本机端口 ${preferred} 不可用，请更换端口。`)))
    server.listen(preferred, host, () => {
      const port = tcpPort(server)
      server.close(() => resolve(port))
    })
  })
}
function clean(message: string, dir: string) {
  return String(message)
    .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '')
    .replaceAll(dir, '.')
    .replaceAll(dir.replaceAll('\\', '/'), '.')
    .replace(
      /(?:authorization\s*[:=]\s*(?:basic\s+|bearer\s+)?|bearer\s+|(?:api[_-]?key|token|password|secret)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi,
      '[已隐藏]'
    )
    .replace(/https?:\/\/[^/\s]*@/gi, '[已隐藏]@')
    .trim()
}

// A grandchild may inherit the two pipes even after npm exits. A blocked
// process-tree cleanup must not keep the host alive or look like a clean run.
export async function drainScript(
  child: { stdout: { destroy: () => void }; stderr: { destroy: () => void } },
  closed: Promise<unknown>,
  timeout = 1500
) {
  let timer: NodeJS.Timeout | undefined
  try {
    if (
      await Promise.race([
        closed.then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), timeout)
        }),
      ])
    )
      return true
    child.stdout.destroy()
    child.stderr.destroy()
    return false
  } finally {
    clearTimeout(timer)
  }
}
function startScript(
  script: { name: string; command: string; dir: string },
  where: ToolPaths,
  stage: string,
  ports: { web: number; api: number },
  phase: string,
  signal: AbortSignal
) {
  const { node, npm } = where
  if (!node || !npm) throw diagnostic('请先在本机安装 Node.js 与 npm，重新打开 Neko。')
  const { web, api } = ports
  const port = phase === 'api' ? api : web
  const args = [npm, 'run', script.name]
  if (['web', 'api'].includes(phase) && /(^|\s)vite(?:\s|$)/.test(script.command)) {
    const flags = []
    if (!/\s--host\b/.test(script.command)) flags.push('--host', host)
    if (!/\s--port\b/.test(script.command)) flags.push('--port', String(port))
    if (!/\s--strictPort\b/.test(script.command)) flags.push('--strictPort')
    if (flags.length) args.push('--', ...flags)
  }
  const base: NodeJS.ProcessEnv = {}
  for (const k of ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'WINDIR', 'LANG', 'NUMBER_OF_PROCESSORS'])
    if (process.env[k]) base[k] = process.env[k]
  const home = path.join(stage, '.neko-home')
  const apiUrl = origin(api || web)
  const env = {
    ...base,
    PATH: where.path,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    CI: 'true',
    BROWSER: 'none',
    NO_COLOR: '1',
    npm_config_offline: 'true',
    npm_config_cache: path.join(home, 'cache'),
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    HOST: host,
    PORT: String(port),
    NEKO_WEB_URL: origin(web),
    NEKO_API_URL: apiUrl,
    API_PORT: String(api || web),
    WEB_PORT: String(web),
    VITE_API_URL: apiUrl,
    VITE_API_BASE_URL: apiUrl,
    REACT_APP_API_URL: apiUrl,
  }
  const launched = Date.now()
  const child = spawn(node, args, {
    cwd: path.join(stage, script.dir),
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    detached: !windows,
  })
  let log = '',
    ended = false,
    stopping: Promise<boolean>
  const append = (data: string) => {
    log = (log + data).slice(-16000)
  }
  child.stdout.setEncoding('utf8').on('data', append)
  child.stderr.setEncoding('utf8').on('data', append)
  const exit = new Promise<number>((resolve) => {
    child.once('error', (e) => {
      append(e.message)
      ended = true
      resolve(-1)
    })
    child.once('exit', (code) => {
      ended = true
      resolve(code ?? -1)
    })
  })
  const closed = new Promise((resolve) => child.once('close', resolve))
  const stop = () => {
    stopping ??= (async () => {
      let confirmed = true
      if (child.pid && !ended) {
        if (windows) {
          confirmed = await new Promise((resolve) =>
            execFile(
              path.join(required(process.env.SystemRoot, 'SystemRoot'), 'System32', 'taskkill.exe'),
              ['/PID', String(child.pid), '/T', '/F'],
              { windowsHide: true, timeout: 6000 },
              (error) => resolve(!error || ended)
            )
          )
          // Some Windows accounts can close their children but cannot enumerate
          // the process tree through taskkill. Only handle our own live npm host.
          if (!confirmed && !ended && where.pwsh) {
            const pwsh = where.pwsh
            const before = Date.now()
            const script = [
              "$ErrorActionPreference='Stop'",
              '$p = Get-Process -Id ([int]$env:NEKO_CHILD)',
              '$t = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()',
              'if ($p.Path -ne $env:NEKO_NODE -or $t -lt [long]$env:NEKO_FROM -or $t -gt [long]$env:NEKO_TO) {exit 1}',
              // npm → cmd → node can lose its parent link as cmd exits.
              // Pin the exact server process before closing the npm tree.
              '$servers = @(Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.StartTime -ge $p.StartTime -and $_.Path -eq $env:NEKO_NODE -and $_.Parent.ProcessName -eq "cmd" -and $_.Parent.Parent.Id -eq $p.Id })',
              'foreach ($server in $servers) { $null = $server.Handle }',
              '$p.Kill($true)',
              'foreach ($server in $servers) { if (!$server.WaitForExit(300)) { $server.Kill($true) } }',
              'if (!$p.WaitForExit(2500)) {exit 1}',
            ].join('; ')
            confirmed = await new Promise((resolve) =>
              execFile(
                pwsh,
                ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
                {
                  windowsHide: true,
                  timeout: 12000,
                  cwd: path.dirname(node),
                  env: {
                    ...base,
                    PATH: where.path,
                    TEMP: home,
                    TMP: home,
                    POWERSHELL_TELEMETRY_OPTOUT: '1',
                    POWERSHELL_UPDATECHECK: 'Off',
                    NEKO_CHILD: String(child.pid),
                    NEKO_NODE: node,
                    NEKO_FROM: String(launched - 20),
                    NEKO_TO: String(before),
                  },
                },
                (error) => resolve(!error || ended)
              )
            )
          }
        } else {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch (e) {
            confirmed = errorInfo(e).code === 'ESRCH'
          }
        }
        if (!ended)
          try {
            child.kill('SIGKILL')
          } catch {
            confirmed = false
          }
      }
      const drained = await drainScript(child, closed)
      return confirmed && drained
    })()
    return stopping
  }
  const abort = () => {
    void stop()
  }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  return {
    exit,
    ended: () => ended,
    tail: () => clean(log, stage),
    close: async () => {
      signal.removeEventListener('abort', abort)
      return stop()
    },
  }
}

// Only attribute a persistent route miss to a member when the approved
// startup script directly names their Node entry. Do not guess on outages.
export function routeOwner(script: { command?: string; dir: string }, files: string[]) {
  const match = script?.command
    ?.trim()
    .match(/^node(?:\.exe)?\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))(?:\s+.*)?$/i)
  if (!match || !script.command || /[;&|<>]/.test(script.command)) return
  const arg = (match[1] ?? match[2] ?? match[3]).replaceAll('\\', '/')
  if (!/\.[cm]?js$/i.test(arg) || arg.startsWith('-') || path.posix.isAbsolute(arg) || arg.includes(':'))
    return
  const file = path.posix.join(script.dir || '.', arg)
  if (files.includes(file)) return file
}

async function ready(
  job: { ended: () => unknown; tail: () => unknown },
  url: string,
  strict: boolean,
  signal: AbortSignal,
  entry: string | undefined
) {
  const deadline = Date.now() + 30000
  let status: number | undefined,
    misses = 0
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    if (job.ended()) throw diagnostic(`服务提前退出。${job.tail()}`, true)
    try {
      const res = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(1200)]),
      })
      status = res.status
      misses = status === 404 ? misses + 1 : 0
      await res.body?.cancel()
      if (res.ok || (!strict && status < 500)) return status
    } catch {
      misses = 0
    }
    await delay(180, undefined, { signal })
  }
  if (strict && entry && misses >= 3) {
    const issue = diagnostic(
      entry +
        ' 服务已响应，但批准的入口 ' +
        new URL(url).pathname +
        ' 持续 HTTP 404。检查路由或静态资源的注册、启动工作目录与相对路径，查阅本地依赖的实际导出与调用方式。只修复分配文件，保持原测试与启动配置。',
      true
    )
    throw Object.assign(issue, { entry })
  }
  throw diagnostic(`服务未就绪 ${url}${status ? ` HTTP ${status}` : ''}。请检查端口、路径与项目依赖。`)
}

function summarize(error: unknown, stage: string, files: string[], script?: { dir: string }) {
  const entry =
    error instanceof Error && 'entry' in error && typeof error.entry === 'string' ? error.entry : undefined
  const retry = error instanceof Error && 'retry' in error && error.retry === true
  const log = clean(error instanceof Error ? error.message : String(error), stage).replaceAll('\\', '/')
  const lines = log
    .split(/\r?\n/)
    .filter((s) => s.trim() && !/^npm (notice|warn|error (cwd|path|command))|^> /.test(s))
  const local = script?.dir ? files.filter((f: string) => f.startsWith(`${script.dir}/`)) : []
  const mentions = (file: string) => {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`(?:^|[^\\w.-])${escaped}(?=$|[^\\w.-])`, windows ? 'i' : '')
    return lines.some((line) => pattern.test(line))
  }
  const paths = entry
    ? [entry]
    : files.filter(
        (f: string) =>
          mentions(f) || (script && local.includes(f) && mentions(f.slice(script.dir.length + 1)))
      )
  if (!paths.length) paths.push(...local)
  const selected = lines.filter(
    (l) =>
      /error|failed|fail\b|expected|actual|not ok|assert|异常|错误|失败/i.test(l) ||
      paths.some((f: string) => l.includes(f))
  )
  const detail = (selected.length ? selected : lines.slice(-5))
    .slice(0, 8)
    .map((s) => s.trim().slice(0, 200))
    .join('\n')
    .slice(0, 900)
  const infrastructure =
    /ENOENT|MODULE_NOT_FOUND|Cannot find package|not recognized|不是内部|EADDRINUSE|command not found/i.test(
      log
    )
  return { paths, detail: detail || '项目脚本未通过', retry: retry && !infrastructure }
}

export function createLiveSession({
  root,
  options = {},
  state,
  signal: parent,
  browser,
  progress = (_outcome: unknown) => {},
}: LiveContext) {
  const { live, tree } = state.project
  const remaining =
    state.policy.budgets.maxWallMs -
    (Date.now() - Date.parse(required(state.localCheckAt ?? state.startedAt, 'start time')))
  const signal = AbortSignal.any([parent, AbortSignal.timeout(Math.max(1, Math.min(remaining, 600000)))])
  const steps: unknown[] = [],
    jobs: ReturnType<typeof startScript>[] = []
  const outcome: {
    startedAt: string
    status: string
    steps: typeof steps
    fingerprint: string
    detail?: string
    failure?: { paths: string[]; summary: string }
    endedAt?: string
    cleanup?: string
  } = { startedAt: now(), status: 'running', steps, fingerprint: tree.fingerprint }
  const send = () => {
    if (!parent.aborted) progress(structuredClone(outcome))
  }
  let stage: string,
    active: { exitCode?: number; phase: string; script?: string; status: string; startedAt: string },
    script: Script | undefined,
    where: ReturnType<ReturnType<typeof hostTools>['live']>,
    ports: { web: number; api: number }
  const begin = (phase: string, cmd?: Script, extra = {}) => {
    script = cmd
    active = { phase, script: cmd?.key, status: 'running', startedAt: now(), ...extra }
    steps.push(active)
    send()
  }
  const pass = (extra: unknown) => {
    Object.assign(active, { status: 'passed', endedAt: now() }, extra)
    send()
  }
  async function prepare() {
    begin('snapshot')
    where = hostTools(root).live()
    if (!where.node || !where.npm) throw diagnostic('请先在本机安装 Node.js 与 npm，重新打开 Neko。')
    // Keep the private copy on the project drive. Never create it inside the working tree.
    stage = await mkdtemp(path.join(path.dirname(path.resolve(root)), '.neko-run-'))
    const actual = await projectTree(root, live, options, { stage, signal })
    if (actual.fingerprint !== tree.fingerprint)
      throw diagnostic('项目在授权后发生变化，请重新核对项目版本。')
    await copyDependencies(root, stage, actual.packages, signal)
    for (const [file, text] of Object.entries<string>(state.documents)) {
      const dest = path.join(stage, file)
      if (!dest.startsWith(stage + path.sep)) throw diagnostic('候选路径超出批准范围。')
      if (text === null) {
        await rm(dest)
        continue
      }
      await mkdir(path.dirname(dest), { recursive: true })
      await writeFile(dest, text, 'utf8')
    }
    await stageDirectories(stage, state.project)
    await mkdir(path.join(stage, '.neko-home'))
    const api = live.api ? await freePort(live.apiPort) : 0
    let web = await freePort(live.webPort)
    if (web === api && !live.webPort) web = await freePort(0)
    if (web === api) throw diagnostic('无法分配两个不同的服务端口。')
    ports = { web, api }
    pass({ files: actual.count, bytes: actual.bytes })
  }
  async function scripts(phase: 'build' | 'test') {
    for (const cmd of live[phase]) {
      signal.throwIfAborted()
      begin(phase, cmd)
      const job = startScript(cmd, where, stage, ports, phase, signal)
      jobs.push(job)
      const exitCode = await job.exit
      await job.close()
      signal.throwIfAborted()
      active.exitCode = exitCode
      if (exitCode !== 0) throw diagnostic(job.tail() || `脚本退出码 ${exitCode}`, true)
      pass({ exitCode })
    }
    return { status: 'passed', scripts: live[phase].length }
  }
  async function start() {
    for (const phase of ['api', 'web'] as const) {
      const cmd = live[phase]
      if (!cmd) continue
      signal.throwIfAborted()
      const url = origin(ports[phase]) + (phase === 'web' ? live.route : live.health || '/')
      begin(phase, cmd, { url })
      const job = startScript(cmd, where, stage, ports, phase, signal)
      jobs.push(job)
      const http = await ready(
        job,
        url,
        phase === 'web' || !!live.health,
        signal,
        routeOwner(cmd, state.project.files)
      )
      pass({ http })
    }
  }
  async function accept() {
    signal.throwIfAborted()
    begin('browser')
    const { web, api } = ports
    const endpoints = { web: origin(web), api: api ? origin(api) : undefined, route: live.route }
    const capture = await browserResult(state, signal, (params) => browser({ ...params, endpoints }))
    signal.throwIfAborted()
    if (jobs.slice(live.build.length + live.test.length).some((j) => j.ended()))
      throw diagnostic('页面验收期间项目服务退出。')
    Object.assign(active, {
      status: capture.result.status,
      endedAt: now(),
      views: capture.result.screenshots.length,
    })
    outcome.status = capture.result.status
    return capture
  }
  function diagnose(error: unknown) {
    const issue = summarize(
      signal.aborted ? diagnostic('项目验收超时，请检查服务或调整任务预算。') : error,
      stage || root,
      state.project.files,
      script
    )
    if (active) Object.assign(active, { status: 'failed', detail: issue.detail, endedAt: now() })
    outcome.status = 'failed'
    outcome.detail = issue.detail
    if (issue.retry)
      outcome.failure = { paths: issue.paths, summary: `${script?.key ?? active?.phase}\n${issue.detail}` }
    return { projectRun: outcome }
  }
  async function cleanup() {
    const stopped = await Promise.allSettled(jobs.map((j) => j.close()))
    outcome.endedAt = now()
    if (stopped.some((item) => item.status !== 'fulfilled' || !item.value)) {
      outcome.cleanup = '尚未确认所有项目进程已退出，请检查本机服务和临时目录。'
      outcome.status = 'failed'
      outcome.detail = outcome.cleanup
      delete outcome.failure
    }
    if (stage)
      try {
        await rm(stage, { recursive: true, force: true, maxRetries: 5 })
      } catch {
        outcome.cleanup = `${outcome.cleanup ?? ''}临时目录仍被占用 · ${stage}`
      }
  }
  return {
    projectRun: outcome,
    prepare,
    start,
    accept,
    diagnose,
    cleanup,
    ...(live.build.length && { build: () => scripts('build') }),
    ...(live.test.length && { test: async () => ({ result: await scripts('test') }) }),
  }
}

export async function runProject(context: LiveContext) {
  return runSession(createLiveSession(context), context.signal)
}
