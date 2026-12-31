import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { crashpadPipeObserver, standaloneEnvironment } from '../desktop/scripts/verifyCrashpad.mts'

// Disposable, simulated startup profiles have no secrets. Keep macOS login
// keychain prompts out of the non-interactive probe. The installed app and
// the separate package integration check still use the real OS keychain.
export function probeKeychainArgs(platform: string) {
  return platform === 'darwin' ? ['--use-mock-keychain'] : []
}

type GraphicsMode = 'default' | 'separate' | 'accelerated'

export function probeEnvironment(folder: string, graphics: GraphicsMode = 'default') {
  const env = standaloneEnvironment(process.env)
  for (const name of Object.keys(env))
    if (/^(?:NEKO_|ELECTRON_|NODE_OPTIONS|NODE_PATH|MOONSHOT_|KIMI_)|API_KEY|TOKEN|PASSWORD/i.test(name))
      delete env[name]
  return Object.assign(env, {
    ...(graphics === 'separate' ? { NEKO_SEPARATE_GPU: '1' } : {}),
    ...(graphics === 'accelerated' ? { NEKO_HARDWARE_ACCELERATION: '1' } : {}),
    NEKO_HOME: path.join(folder, 'profile'),
    NEKO_VERIFY_WINDOW: 'hidden',
    NEKO_VERIFY_BUDGET: '1',
    NEKO_SIMULATION: '1',
    NEKO_CODEX_ENABLED: '0',
    NEKO_BAILIAN_ENABLED: '0',
    NEKO_AGY_ENABLED: '0',
    APPDATA: path.join(folder, 'Roaming'),
    LOCALAPPDATA: path.join(folder, 'Local'),
    XDG_CONFIG_HOME: path.join(folder, 'config'),
    XDG_CACHE_HOME: path.join(folder, 'cache'),
    USERPROFILE: folder,
    HOME: folder,
  })
}

export function median(values: unknown) {
  if (!Array.isArray(values) || !values.length || values.some((x) => !Number.isSafeInteger(x) || x <= 0))
    throw Error('无效的性能样本')
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

const roles = ['browser', 'engine', 'gpu', 'other', 'renderer']
const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0

export function launchMetrics(
  coldStartMs: number,
  report: {
    samples: number[]
    pssSamplesKiB?: number[]
    workingSetsKiB: Record<string, number>[]
    milestonesMs: Record<string, number>
  },
  platform: string = process.platform
) {
  const { samples, workingSetsKiB, milestonesMs } = report
  if (!Array.isArray(samples) || samples.length !== 5) throw Error('需要五次空闲内存采样')
  const rssKiB = median(samples)
  const pssSamplesKiB = platform === 'linux' ? report.pssSamplesKiB : undefined
  if (platform === 'linux' && (!Array.isArray(pssSamplesKiB) || pssSamplesKiB.length !== samples.length))
    throw Error('Linux 需要五次完整的 PSS 样本')
  const idleKiB = pssSamplesKiB ? median(pssSamplesKiB) : rssKiB
  if (!Array.isArray(workingSetsKiB) || workingSetsKiB.length !== samples.length)
    throw Error('进程内存采样不完整')
  for (const [i, parts] of workingSetsKiB.entries()) {
    if (
      !parts ||
      Object.keys(parts).length !== roles.length ||
      !roles.every((key) => nonnegative(parts[key])) ||
      !parts.engine ||
      !parts.browser ||
      !parts.renderer ||
      roles.reduce((sum, key) => sum + parts[key], 0) !== samples[i]
    )
      throw Error(`第 ${i + 1} 次进程内存分项与采样结果不一致`)
  }
  // Windows can finish local maintenance before Chromium is ready or vice versa.
  if (!milestonesMs) throw Error('缺少启动阶段记录')
  const { ready, maintenance, window, engine, loaded } = milestonesMs
  if (
    ![ready, maintenance, window, engine, loaded, coldStartMs].every(nonnegative) ||
    !coldStartMs ||
    Math.max(ready, maintenance) > window ||
    window > engine ||
    engine > loaded ||
    loaded > coldStartMs
  )
    throw Error('启动阶段计时无效')
  return { coldStartMs, idleKiB, rssKiB, pssSamplesKiB, samples, workingSetsKiB, milestonesMs }
}

export async function sampleDesktop(
  executable: string,
  version: string,
  args: string[] = [],
  graphics: GraphicsMode = 'default'
) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'neko-budget-'))
  try {
    const env = probeEnvironment(folder, graphics)
    for (const dir of [env.NEKO_HOME, env.APPDATA, env.LOCALAPPDATA]) await mkdir(dir)
    if (process.platform === 'darwin') {
      for (const name of ['Application Support', 'Caches', 'Preferences', 'Logs'])
        await mkdir(path.join(folder, 'Library', name), { recursive: true })
    }
    const start = performance.now()
    const child = spawn(
      executable,
      [
        ...args,
        ...probeKeychainArgs(process.platform),
        `--user-data-dir=${env.NEKO_HOME}`,
        '--enable-logging=file',
        `--log-file=${folder}/electron.log`,
      ],
      {
        cwd: path.dirname(executable),
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    )
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, 40000)
    let stream = '',
      coldStartMs = 0
    try {
      let pipeError = false
      const reportPipeError = () => {
        pipeError = true
      }
      // Each channel can end in a partial line. Never join fragments across channels.
      let diagnostic = ''
      child.stderr.on('data', crashpadPipeObserver(reportPipeError))
      child.stderr.on('data', (data) => {
        diagnostic = (diagnostic + data.toString()).slice(-8192)
      })
      const observeStdout = crashpadPipeObserver(reportPipeError)
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        stream = (stream + chunk).slice(-65536)
        if (!coldStartMs && stream.includes('[neko-budget] interactive'))
          coldStartMs = Math.ceil(performance.now() - start)
        observeStdout(chunk)
      })
      const status = await new Promise((resolve, reject) =>
        child.once('error', reject).once('close', resolve)
      )
      const log = await readFile(path.join(folder, 'electron.log'), 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
      crashpadPipeObserver(reportPipeError)(log)
      if (pipeError) throw Error('Crashpad TransactNamedPipe (0xE9) during desktop startup')
      const line = stream.match(/^\[neko-budget\] measured (\{.*\})\r?$/m)?.[1]
      if (status !== 0 || !coldStartMs || !line) {
        // Never print complete child output, session keys or Chromium logs.
        const progress = stream.match(/\[neko-budget\] stage \w+ \d+/g)
        const errors = diagnostic.match(
          /(?:Linux PSS [^\r\n]{1,125}|Invalid Pss for PID \d+|\bE[A-Z_]{3,28}\b|\w*Error: [\u4e00-\u9fa5，。]{3,48})/g
        )
        throw Error(
          `Electron 未返回完整首屏样本，退出码 ${status} ${JSON.stringify({
            timedOut,
            signal: child.signalCode,
            progress,
            coldStartMs,
            measured: !!line,
            errors: errors?.slice(-4),
          })}`
        )
      }
      const report = JSON.parse(line)
      const { assets, version: observed } = report
      if (observed !== version || !Array.isArray(assets) || !assets.length)
        throw Error('待测版本或测量结果不一致')
      return { ...launchMetrics(coldStartMs, report), assets }
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 4 })
  }
}

// Exercise both opt-outs on the packaged app outside the default budget runs.
export async function verifyGraphicsModes(executable: string, version: string) {
  for (const mode of ['separate', 'accelerated'] as const) {
    const result = await sampleDesktop(executable, version, [], mode)
    if (!result.workingSetsKiB.every((sample) => sample.gpu > 0)) throw Error(`独立图形进程未启动 (${mode})`)
    console.log(`PASS packaged ${mode} GPU mode`)
  }
}
