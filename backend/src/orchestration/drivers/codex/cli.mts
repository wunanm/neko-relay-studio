import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { errorInfo } from '../../../errorInfo.mjs'
import { required } from '../../../required.mjs'
import { childEnv } from '../../../runtimeSafety.mjs'
import { jsonLines, outputEvents } from '../../../streams.mjs'
import { runProcess } from '../shared/process.mjs'
import { DEFAULT_GPT_MODEL_CATALOG, REASONING_EFFORTS } from './models.mjs'
import { codexStream } from './stream.mjs'

const CODEX_MODEL = 'gpt-6.3-astra'
const MAX_CODEX_OUTPUT = 20 * 1024 * 1024
const SAFE_MODEL_ID_REGEX = /^[a-zA-Z0-9._-]{2,64}$/

export function isValidGptModelId(value: string) {
  return typeof value === 'string' && SAFE_MODEL_ID_REGEX.test(value.trim())
}

const commonEfforts = REASONING_EFFORTS.slice(0, 4)
export function supportedEfforts(entry: { supported_reasoning_levels: unknown }) {
  const rows = entry?.supported_reasoning_levels
  if (!Array.isArray(rows)) return commonEfforts
  const levels = REASONING_EFFORTS.filter((e) => rows.some((v) => (v?.effort ?? v) === e))
  return levels.length ? levels : commonEfforts
}
export async function checkEffort(model: string, effort: string) {
  const catalog = await codexModels()
  const selected = catalog.gptModels.find((m) => m.id === model)
  const levels = selected?.efforts ?? commonEfforts
  if (!levels.includes(effort))
    throw Object.assign(Error(`${model} 不支持该推理强度，请选择 ${levels.join(' / ')}`), {
      status: 400,
    })
  return effort
}
export async function codexModels() {
  const gptMap: Map<
    string,
    {
      id: string
      label: string
      tagline: string
      defaultEffort: string
      efforts: string[]
      hidden?: boolean
      contextWindow?: number
    }
  > = new Map(DEFAULT_GPT_MODEL_CATALOG.map((item) => [item.id, { ...item, efforts: commonEfforts }]))

  try {
    const cachePath = path.join(
      process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
      'models_cache.json'
    )
    const raw = await readFile(cachePath, 'utf8')
    const parsed = JSON.parse(raw)
    const list = Array.isArray(parsed) ? parsed : parsed?.models || []

    for (const entry of list) {
      const slug = String(entry?.slug || entry?.id || '').trim()
      if (!slug || slug === 'codex-auto-review' || !isValidGptModelId(slug)) {
        continue
      }
      if (!gptMap.has(slug)) {
        gptMap.set(slug, {
          id: slug,
          efforts: commonEfforts,
          label: String(entry?.display_name || entry?.name || slug),
          tagline: String(entry?.description || 'Codex 可用模型'),
          defaultEffort: REASONING_EFFORTS.includes(entry?.default_reasoning_level)
            ? entry.default_reasoning_level
            : 'medium',
        })
      }
      const item = required(gptMap.get(slug), 'item')
      item.efforts = supportedEfforts(entry)
      item.hidden = entry.visibility === 'hide'
      if (Number.isFinite(entry?.context_window) && entry.context_window > 0) {
        const pct = Number(entry?.effective_context_window_percent)
        item.contextWindow = Math.round(entry.context_window * (pct > 0 && pct <= 100 ? pct / 100 : 1))
      }
      if (!item.efforts.includes(item.defaultEffort)) item.defaultEffort = item.efforts[0]
    }
  } catch {
    // 若本机无 models_cache.json 则直接使用内置精选目录
  }

  return {
    gptModels: Array.from(gptMap.values()),
    reasoningEfforts: commonEfforts,
  }
}

async function executeCodex({
  images = [],
  workspacePath,
  outputFile,
  prompt,
  model = CODEX_MODEL,
  reasoningEffort = 'high',
  meter = false,
  onOutput,
  proxyPort,
  signal,
}: {
  images?: string[]
  workspacePath: string
  outputFile: string
  prompt: string
  model?: string
  reasoningEffort?: string
  meter?: boolean
  onOutput?: (chunk: { stream: string; text: string }) => void
  proxyPort?: number
  signal?: AbortSignal
}) {
  const chosenModel = isValidGptModelId(model) ? model.trim() : CODEX_MODEL
  const chosenEffort = REASONING_EFFORTS.includes(reasoningEffort) ? reasoningEffort : 'high'

  const args = [
    'exec',
    ...(meter ? ['--json', '--sandbox', 'read-only'] : []),
    '--ignore-user-config',
    '--skip-git-repo-check',
    '-m',
    chosenModel,
    '-c',
    `model_reasoning_effort="${chosenEffort}"`,
    ...images.flatMap((file) => ['-i', file]),
    '-C',
    workspacePath,
    '-o',
    outputFile,
    '-',
  ]

  const proxy = proxyPort ? `http://127.0.0.1:${proxyPort}` : ''
  const options = {
    env: proxy
      ? {
          ...childEnv('CODEX_HOME', 'OPENAI_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'),
          HTTP_PROXY: proxy,
          HTTPS_PROXY: proxy,
          NO_PROXY: '127.0.0.1,localhost,::1',
        }
      : childEnv('CODEX_HOME', 'OPENAI_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'),
    input: prompt,
    timeout: 30 * 60 * 1000,
    onOutput,
    signal,
  }

  if (process.platform !== 'win32') {
    await runProcess('codex', args, options)
    return
  }

  // Windows 原生可执行文件优先；npm 安装时可能只有 codex.cmd。
  try {
    await runProcess('codex.exe', args, options)
    return
  } catch (error) {
    if (errorInfo(error).code !== 'ENOENT') {
      throw error
    }
  }

  if (/["\r\n\0]/.test(workspacePath + outputFile)) {
    throw new Error('Codex 工作区或输出文件路径无效。')
  }

  // 固定命令模板，用户的提示词只通过 stdin 传输。
  // 路径通过环境变量传入，避免将工作区文本拼接进命令。
  const command =
    '"codex.cmd exec --ignore-user-config --skip-git-repo-check ' +
    (meter ? '--json --sandbox read-only ' : '') +
    `-m ${chosenModel} -c model_reasoning_effort=""${chosenEffort}"" ` +
    images.map((_, i) => `-i "%NEKO_IMAGE_${i}%" `).join('') +
    '-C "%RELAY_CODEX_WORKSPACE%" -o "%RELAY_CODEX_OUTPUT%" -"'

  await runProcess('cmd.exe', ['/d', '/v:off', '/s', '/c', command], {
    ...options,
    windowsVerbatimArguments: true,
    env: {
      ...options.env,
      ...Object.fromEntries(images.map((file, i) => [`NEKO_IMAGE_${i}`, file])),
      RELAY_CODEX_WORKSPACE: workspacePath,
      RELAY_CODEX_OUTPUT: outputFile,
    },
  })
}

export async function runCodexBridge({
  images = [],
  onDelta,
  workspacePath,
  handoffPrompt,
  model = CODEX_MODEL,
  reasoningEffort = 'high',
  meter = false,
  onOutput,
  proxyPort,
  signal,
}: {
  images?: string[]
  workspacePath: string
  handoffPrompt: string
  model?: string
  reasoningEffort?: string
  meter?: boolean
  proxyPort?: number
  signal?: AbortSignal
  onDelta?: (event: object) => void
  onOutput?: (chunk: { stream: string; text: string }) => void
}) {
  if (!handoffPrompt?.trim()) {
    throw new Error('交接包为空，无法启动 Codex。')
  }

  const chosenModel = isValidGptModelId(model) ? model.trim() : CODEX_MODEL
  const chosenEffort = REASONING_EFFORTS.includes(reasoningEffort) ? reasoningEffort : 'high'

  if (meter && onDelta) {
    const result = await codexStream({
      images,
      workspacePath,
      handoffPrompt,
      onDelta,
      signal,
      proxyPort,
      model: chosenModel,
      reasoningEffort: chosenEffort,
    })
    if (result) return result
  }
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'neko-gpt-codex-'))

  const outputFile = path.join(temporaryDirectory, 'codex-response.txt')

  let usage: { input: number; output: number; cached?: number } | undefined
  const emit = outputEvents('codex', onDelta)
  const parse = jsonLines(
    (e: {
      usage?: { input_tokens: number; output_tokens: number; cached_input_tokens?: number }
      type: string
    }) => {
      emit(e)
      const u = e.usage
      if (
        e.type === 'turn.completed' &&
        u &&
        Number.isSafeInteger(u.input_tokens) &&
        Number.isSafeInteger(u?.output_tokens)
      ) {
        usage ??= { input: 0, output: 0 }
        usage.input += u.input_tokens
        usage.output += u.output_tokens
        if (
          u.cached_input_tokens !== undefined &&
          Number.isSafeInteger(u.cached_input_tokens) &&
          u.cached_input_tokens >= 0
        ) {
          usage.cached = (usage.cached || 0) + u.cached_input_tokens
        }
      }
    }
  )
  const count = ({ stream, text }: { stream: string; text: string }) => {
    if (stream === 'stdout') parse(text)
  }
  try {
    await executeCodex({
      images,
      workspacePath,
      outputFile,
      prompt: handoffPrompt,
      model: chosenModel,
      reasoningEffort: chosenEffort,
      meter,
      onOutput: meter ? count : onOutput,
      proxyPort,
      signal,
    })

    if (meter) parse('\n')
    if (signal?.aborted) {
      throw new Error('Codex 接力任务已取消。')
    }

    let info: import('node:fs').Stats

    try {
      info = await stat(outputFile)
    } catch (error) {
      if (errorInfo(error).code === 'ENOENT') {
        throw new Error('Codex 已结束，但没有生成最终回复文件。')
      }

      throw error
    }

    if (!info.isFile() || info.size === 0) {
      throw new Error('Codex 返回了空回复。')
    }

    if (info.size > MAX_CODEX_OUTPUT) {
      throw new Error('Codex 回复超过 20 MiB 限制。')
    }

    const rawResponse = await readFile(outputFile, 'utf8')

    if (!rawResponse.trim()) {
      throw new Error('Codex 回复不包含有效文本。')
    }

    return {
      model: chosenModel,
      reasoningEffort: chosenEffort,
      usage,
      rawResponse,
    }
  } finally {
    await rm(temporaryDirectory, {
      recursive: true,
      force: true,
    }).catch(() => {})
  }
}

export { CODEX_MODEL }
