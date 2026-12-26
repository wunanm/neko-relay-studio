import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export function probeEnvironment(folder: string) {
  const env = { ...process.env }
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
      child.stderr.resume()
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        stream = (stream + chunk).slice(-65536)
        if (!coldStartMs && stream.includes('[neko-budget] interactive'))
          coldStartMs = Math.ceil(performance.now() - start)
      })
      const status = await new Promise((resolve, reject) =>
        child.once('error', reject).once('close', resolve)
      )
      const line = stream.match(/^\[neko-budget\] measured (\{.*\})\r?$/m)?.[1]
      if (status !== 0 || !coldStartMs || !line) throw Error(`Electron 未返回完整首屏样本，退出码 ${status}`)
      const { samples, assets, version: observed } = JSON.parse(line)
      if (
        observed !== version ||
        !Array.isArray(samples) ||
        samples.length !== 5 ||
        !Array.isArray(assets) ||
        !assets.length
      )
        throw Error('待测版本或测量结果不一致')
      return { coldStartMs, idleKiB: median(samples), samples, assets }
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 4 })
  }
}
