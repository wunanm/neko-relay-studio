import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { crashpadPipeObserver, standaloneEnvironment } from '../desktop/scripts/verifyCrashpad.mts'

export function probeEnvironment(folder: string) {
  const env = standaloneEnvironment(process.env)
  for (const name of Object.keys(env))
    if (/^(?:NEKO_|ELECTRON_|NODE_OPTIONS|NODE_PATH|MOONSHOT_|KIMI_)|API_KEY|TOKEN|PASSWORD/i.test(name))
      delete env[name]
  return Object.assign(env, {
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
    workingSetsKiB: Record<string, number>[]
    milestonesMs: Record<string, number>
  }
) {
  const { samples, workingSetsKiB, milestonesMs } = report
  if (!Array.isArray(samples) || samples.length !== 5) throw Error('需要五次空闲内存采样')
  const idleKiB = median(samples)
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
  return { coldStartMs, idleKiB, samples, workingSetsKiB, milestonesMs }
}

export async function sampleDesktop(executable: string, version: string, args: string[] = []) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'neko-budget-'))
  try {
    const env = probeEnvironment(folder)
    for (const dir of [env.NEKO_HOME, env.APPDATA, env.LOCALAPPDATA]) await mkdir(dir)
    const start = performance.now()
    const child = spawn(
      executable,
      [
        ...args,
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
    const timer = setTimeout(() => child.kill('SIGKILL'), 40000)
    let stream = '',
      coldStartMs = 0
    try {
      let pipeError = false
      const reportPipeError = () => {
        pipeError = true
      }
      // Each channel can end in a partial line. Never join fragments across channels.
      child.stderr.on('data', crashpadPipeObserver(reportPipeError))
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
      if (status !== 0 || !coldStartMs || !line) throw Error(`Electron 未返回完整首屏样本，退出码 ${status}`)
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
