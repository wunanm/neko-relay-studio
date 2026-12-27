import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { required } from '../../../required.mts'
import { childEnv } from '../../../runtimeSafety.mts'
import { jsonLines, outputEvents } from '../../../streams.mts'
import { completion } from '../shared/completion.mts'
import { proxyPort } from '../shared/proxy.mts'
import { FISH_REASONING_EFFORTS } from './effort.mts'
import { bailianModel } from './pricing.mts'

export { bailianModel }
export async function dshPath() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    const file = path.resolve(dir, 'dsh.cmd')
    if ((await stat(file).catch(() => null))?.isFile()) {
      const root = path.resolve(dir, '../../../..')
      const exe = path.join(root, 'DeepSeek Harness.exe')
      const cli = path.join(
        root,
        'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'
      )
      if ((await stat(exe).catch(() => null))?.isFile()) return { exe, cli }
    }
  }
  throw Error('未找到 Windows DeepSeek Harness 的 dsh.cmd，请检查 PATH 后重启工坊。')
}
async function credentials(env: NodeJS.ProcessEnv) {
  // Desktop DSH stores the reference locally. The headless host may not export it.
  if (!env.BAILIAN_API_KEY) {
    const file = path.join(env.DSH_HOME || `${os.homedir()}/.dsh`, '.credentials.yaml')
    const raw = await readFile(file, 'utf8').catch(() => '')
    const key = raw.match(/^[ \t]+BAILIAN_API_KEY:[ \t]*['"]?(sk-[a-zA-Z0-9._-]+)['"]?[ \t]*\r?$/m)?.[1]
    if (key) env.BAILIAN_API_KEY = key
  }
}

export async function fishAvailable() {
  try {
    return await dshPath()
  } catch (error) {
    const env = { BAILIAN_API_KEY: process.env.BAILIAN_API_KEY, DSH_HOME: process.env.DSH_HOME }
    await credentials(env)
    if (env.BAILIAN_API_KEY) return { direct: true }
    throw error
  }
}
// Resolve once so the grant identity and the key used at dispatch cannot diverge.
export async function bindBailian(source: NodeJS.ProcessEnv, model: string) {
  const env = { BAILIAN_API_KEY: source.BAILIAN_API_KEY, DSH_HOME: source.DSH_HOME }
  await credentials(env)
  const key = env.BAILIAN_API_KEY
  if (!key) return null
  return {
    accountKey: createHash('sha256').update(`neko-bailian:${env.BAILIAN_API_KEY}`).digest('hex').slice(0, 24),
    invoke: (request: Parameters<typeof completion>[3]) =>
      completion(
        'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        key,
        model,
        request,
        '百炼'
      ),
  }
}

export async function bailian(request: Parameters<typeof completion>[3]) {
  const env = { BAILIAN_API_KEY: process.env.BAILIAN_API_KEY, DSH_HOME: process.env.DSH_HOME }
  await credentials(env)
  if (!env.BAILIAN_API_KEY) throw Error('未配置百炼 API Key')
  const reasoningEffort = request.reasoningEffort ?? 'high'
  if (!FISH_REASONING_EFFORTS.includes(reasoningEffort)) throw Error('大肥鱼思考档位无效。')
  return completion(
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    env.BAILIAN_API_KEY,
    bailianModel,
    { ...request, reasoningEffort },
    '百炼'
  )
}
export async function runDsh({
  onDelta,
  workspacePath,
  handoffPrompt,
  signal,
  proxyPort: port,
  reasoningEffort,
}: {
  onDelta?: (event: object) => void
  workspacePath: string
  handoffPrompt: string
  signal?: AbortSignal
  proxyPort?: number
  reasoningEffort?: string
}) {
  const { exe, cli } = await dshPath()
  const proxy = port ? `http://127.0.0.1:${proxyPort(port)}` : ''
  const env = {
    ...childEnv('DSH_HOME', 'BAILIAN_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'),
    ELECTRON_RUN_AS_NODE: '1',
    DSH_PERMISSION_MODE: 'read-only',
  }
  await credentials(env)
  if (proxy)
    Object.assign(env, {
      HTTP_PROXY: proxy,
      HTTPS_PROXY: proxy,
      NODE_USE_ENV_PROXY: '1',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    })
  const effort = reasoningEffort ?? 'high'
  if (!FISH_REASONING_EFFORTS.includes(effort)) throw Error('大肥鱼思考档位无效。')
  let patch = fileURLToPath(new URL('../../../bailian.yml', import.meta.url))
  let scratch = ''
  if (effort !== 'high') {
    const raw = await readFile(patch, 'utf8')
    const text = raw.replace(/(id:\s*agent-default-model\b[\s\S]*?reasoningEffort:\s*)[a-z]+/, `$1${effort}`)
    if (text === raw) throw Error('百炼配置缺少大肥鱼思考档位。')
    scratch = await mkdtemp(path.join(os.tmpdir(), 'relay-dsh-'))
    patch = path.join(scratch, 'bailian.yml')
    await writeFile(patch, text, 'utf8')
  }
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(exe, ['--expose-internals', cli, 'headless', '--patch', patch, '--json', '-'], {
        cwd: workspacePath,
        env,
        windowsHide: true,
        signal,
        timeout: 600000,
        stdio: 'pipe',
      })
      let out = '',
        err = '',
        overflow = false
      const parse = jsonLines(outputEvents('dsh', onDelta))
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        if (overflow) return
        if (onDelta) parse(chunk)
        out += chunk
        if (out.length > 2000000) {
          overflow = true
          child.kill()
        }
      })
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        err = (err + chunk).slice(-3000)
      })
      child.stdin.on('error', () => {})
      child.on('error', reject)
      child.on('close', (code) => {
        if (onDelta) parse('\n')
        if (overflow) return reject(Error('DSH 输出超过上限，已停止'))
        if (/"(?:kind|reason)"\s*:\s*"max-tokens"/.test(out)) return reject(Error('DSH max-tokens'))
        if (code !== 0)
          err += out
            .split('\n')
            .filter((line) => line.includes('"error"'))
            .join(' ')
            .slice(-3000)
        if (child.signalCode && !signal?.aborted)
          return reject(Error('DSH 进程超时或中途退出，请检查连接或换人继续'))
        if (code !== 0 || !out.trim())
          return reject(
            Error(
              /quota|429|余额|额度|usage.limit|rate.limit/i.test(err)
                ? 'quota'
                : /401|403|login|api.key/i.test(err)
                  ? '登录'
                  : 'DSH 无有效输出，请检查客户端状态、网络与模型配置。'
            )
          )
        try {
          resolve(parseDsh(out))
        } catch (e) {
          reject(e)
        }
      })
      child.stdin.end(handoffPrompt, 'utf8')
    })
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}
export function parseDsh(out: string) {
  let rawResponse = '',
    usage: { input: number; output: number } | undefined
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    let entry: {
      type?: string
      phase?: string
      text?: string
      reason?: { kind?: string }
      data?: { reason?: { kind?: string } }
      usage?: { inputTokens: number; outputTokens: number }
    }
    try {
      entry = JSON.parse(line)
    } catch {
      throw Error('DSH 事件解析失败')
    }
    if (entry.reason?.kind === 'max-tokens' || entry.data?.reason?.kind === 'max-tokens')
      throw Error('DSH max-tokens')
    if (entry.type === 'error' || entry.reason?.kind === 'error')
      throw Error(
        /429|quota|余额|额度|rate.limit/i.test(line) ? 'quota' : '百炼请求失败，请检查 DSH 百炼配置'
      )
    if (entry.type === 'final' && typeof entry.text === 'string') rawResponse = entry.text
    const u = entry.usage
    if (
      entry.phase === 'step_end' &&
      Number.isSafeInteger(u?.inputTokens) &&
      Number.isSafeInteger(u?.outputTokens)
    ) {
      usage ??= { input: 0, output: 0 }
      usage.input += required(u, 'u').inputTokens
      usage.output += required(u, 'u').outputTokens
    }
  }
  if (!rawResponse.trim()) throw Error('百炼未返回最终答复')
  return { rawResponse, usage }
}
