export type ToolCall = { id: string; type: string; function: { name: string; arguments: string } }
export type CompletionRequest = Parameters<typeof completion>[3] & {
  onFinalReceipt?: (receipt: object) => void
}
export type CompletionInvoker = (
  request: CompletionRequest
) => Promise<Awaited<ReturnType<typeof completion>> & { billedMicros?: number }>

import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { errorInfo } from '../../../errorInfo.mts'
import type { CompletionTrace } from './completionTrace.mts'

function tokenUsage(usage: {
  prompt_tokens: number
  completion_tokens: number
  prompt_tokens_details?: { cached_tokens?: number }
  prompt_cache_hit_tokens?: number
  completion_tokens_details?: { reasoning_tokens?: number }
  total_tokens: number
}):
  | { input: number; output: number; cached?: number; thinking?: number; reportedTotal?: number }
  | undefined {
  const input = usage?.prompt_tokens,
    output = usage?.completion_tokens
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) return
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens
  const thinking = usage.completion_tokens_details?.reasoning_tokens
  return {
    input,
    output,
    ...(cached !== undefined && Number.isSafeInteger(cached) && cached >= 0 && { cached }),
    ...(thinking !== undefined && Number.isSafeInteger(thinking) && thinking >= 0 && { thinking }),
    ...(Number.isSafeInteger(usage.total_tokens) &&
      usage.total_tokens >= 0 && { reportedTotal: usage.total_tokens }),
  }
}

export class CompletionLimitError extends Error {
  readonly usage: ReturnType<typeof tokenUsage>
  readonly receipt?: string

  constructor(label: string, usage: ReturnType<typeof tokenUsage>, receipt?: string) {
    super(`${label} 输出上限`)
    this.usage = usage
    this.receipt = receipt
  }
}

// A failed wire response can still contain the provider's measured usage.
export class CompletionResponseError extends Error {
  constructor(message: string, usage?: ReturnType<typeof tokenUsage>, receipt?: string) {
    super(message)
    this.usage = usage
    this.receipt = receipt
  }
  readonly usage?: ReturnType<typeof tokenUsage>
  readonly receipt?: string
}

function outputLimit(
  label: string,
  maxOutputTokens: number | undefined,
  usage: ReturnType<typeof tokenUsage>,
  receipt?: string
) {
  // Legacy callers expect a rejection. Only quoted turns understand the truncated result.
  if (maxOutputTokens === undefined) throw new CompletionLimitError(label, usage, receipt)
  return { rawResponse: '', truncated: true, usage, receipt }
}

// Some upstream failures include a usage receipt. Read only a bounded JSON
// envelope, never count untrusted estimates from error text or nested details.
async function errorUsage(res: Response, trace?: CompletionTrace) {
  const limit = 65536
  if (!res.body || !res.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return
  if (Number(res.headers.get('content-length')) > limit) return
  const reader = res.body.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  let expired = false
  const timer = setTimeout(() => {
    expired = true
    cancel()
  }, 1500)
  try {
    let size = 0
    const bytes: Uint8Array[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (expired) return
      if (done) break
      size += value.byteLength
      if (size > limit) {
        cancel()
        return
      }
      bytes.push(value)
    }
    const data = JSON.parse(Buffer.concat(bytes).toString('utf8'))
    trace?.identify(data?.id)
    const usage = tokenUsage(data?.usage)
    const valid =
      usage &&
      usage.input + usage.output <= 16_777_216 &&
      (usage.reportedTotal === undefined || usage.reportedTotal === usage.input + usage.output) &&
      (usage.cached ?? 0) <= usage.input &&
      (usage.thinking ?? 0) <= usage.output
    trace?.observe(undefined, data?.usage, !!valid)
    return valid ? usage : undefined
  } catch {
    // The HTTP failure remains authoritative, even if the error body cannot be decoded.
    return
  } finally {
    clearTimeout(timer)
    reader.releaseLock()
  }
}

// Retry only failures which could not have sent the POST. A lost reply,
// response status, reset, abort or read timeout must never spend a second call.
async function sendCompletion(
  url: string,
  options: RequestInit & { signal: AbortSignal },
  reconnect: boolean
) {
  try {
    return await fetch(url, options)
  } catch (error) {
    if (
      !reconnect ||
      options.signal.aborted ||
      !['UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN', 'ECONNREFUSED'].includes(errorInfo(error).cause?.code ?? '')
    )
      throw error
    await delay(400, undefined, { signal: options.signal })
    return fetch(url, options)
  }
}

async function imageContent(images: string[], handoffPrompt: string | undefined) {
  const content: ({ type: 'text'; text?: string } | { type: 'image_url'; image_url: { url: string } })[] = [
    { type: 'text', text: handoffPrompt },
  ]
  let size = 0
  for (const file of images) {
    const bytes = await readFile(file)
    size += bytes.length
    if (size > 32 * 1024 * 1024) throw Error('视觉接口图片总量超过 32 MiB，请减少图片')
    const mime = file.endsWith('.jpg') ? 'jpeg' : file.endsWith('.webp') ? 'webp' : 'png'
    content.push({
      type: 'image_url',
      image_url: { url: `data:image/${mime};base64,${bytes.toString('base64')}` },
    })
  }
  return content
}

export async function completion(
  url: string,
  key: string,
  model: string,
  {
    handoffPrompt,
    outputSchema,
    signal,
    onDelta,
    images = [],
    reasoningEffort,
    maxOutputTokens,
    onRequestId,
    trace,
    messages,
    tools,
  }: {
    handoffPrompt?: string
    outputSchema?: object
    signal: AbortSignal
    images?: string[]
    reasoningEffort?: string
    onDelta?: (event: { type: string; textDelta: string }) => void
    maxOutputTokens?: number
    onRequestId?: (id: string) => void
    trace?: CompletionTrace
    messages?: object[]
    tools?: object[]
  },
  label: string
): Promise<{
  rawResponse: string
  usage?: ReturnType<typeof tokenUsage>
  receipt?: string
  truncated?: boolean
  toolCalls?: ToolCall[]
}> {
  // The planner includes its schema before pricing. Keep that exact prompt on
  // chat-compatible routes, including providers without JSON Schema mode.
  if (outputSchema && !messages) {
    const schema = JSON.stringify(outputSchema)
    if (!handoffPrompt?.includes(schema))
      handoffPrompt = `${handoffPrompt ?? ''}\n仅返回符合此 JSON Schema 的对象：${schema}`
  }
  const content = await imageContent(images, handoffPrompt)
  trace?.sending()
  const res = await sendCompletion(
    url,
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
      headers: {
        'content-type': 'application/json',
        ...(key && { authorization: `Bearer ${key}` }),
      },
      body: JSON.stringify({
        model,
        ...(label === '百炼'
          ? {
              enable_thinking: maxOutputTokens === undefined,
              ...(maxOutputTokens === undefined ? {} : { max_tokens: maxOutputTokens }),
              ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
            }
          : label === '兼容 API'
            ? { max_tokens: maxOutputTokens, ...(reasoningEffort && { reasoning_effort: reasoningEffort }) }
            : maxOutputTokens === undefined
              ? {}
              : { max_tokens: maxOutputTokens }),
        ...(onDelta ? { stream: true, stream_options: { include_usage: true } } : {}),
        ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
        messages: messages ?? [{ role: 'user', content: images.length ? content : handoffPrompt }],
      }),
    },
    label === '百炼' && !!tools?.length
  ).catch((error) => {
    trace?.fail('transport')
    throw error
  })
  const stream = !!onDelta && res.headers.get('content-type')?.includes('text/event-stream') === true
  trace?.received(res, stream)
  const requestId = res.headers.get('x-request-id')
  if (requestId) onRequestId?.(requestId)
  if (!res.ok) {
    trace?.fail('http')
    throw new CompletionResponseError(`${label} HTTP ${res.status}`, await errorUsage(res, trace))
  }
  if (stream && onDelta) return readStream(res, label, onDelta, maxOutputTokens, trace)

  const data = await res.json().catch((error: unknown) => {
    trace?.fail(error instanceof SyntaxError ? 'invalid_json' : 'read_error')
    throw new CompletionResponseError(`${label} 响应无法解析`)
  })
  const usage = tokenUsage(data?.usage)
  const receipt = typeof data?.id === 'string' ? data.id : undefined
  const choice = data?.choices?.[0]
  const finish = choice?.finish_reason
  trace?.identify(receipt)
  trace?.observe(finish, data?.usage, !!usage)
  if (finish === 'length') {
    trace?.fail('output_limit')
    return outputLimit(label, maxOutputTokens, usage, receipt)
  }
  const cause = jsonIssue(data?.error, finish, choice?.message?.tool_calls)
  if (cause) {
    trace?.fail(cause)
    throw new CompletionResponseError(`${label} 输出中断`, usage, receipt)
  }
  return {
    ...(maxOutputTokens !== undefined || onRequestId ? { receipt, truncated: false } : {}),
    rawResponse: choice?.message?.content,
    ...(tools?.length && { toolCalls: choice?.message?.tool_calls }),
    usage,
  }
}

function jsonIssue(error: unknown, finish: unknown, calls: unknown) {
  if (error) return 'provider_error'
  if (finish === 'content_filter') return 'filtered'
  if (finish === 'tool_calls' && (!Array.isArray(calls) || !calls.length)) return 'missing_tools'
  // Older compatible endpoints omit finish_reason entirely.
  if (finish !== undefined && finish !== 'stop' && finish !== 'tool_calls') return 'incomplete'
}

async function readStream(
  res: Response,
  label: string,
  onDelta: (arg1: { type: string; textDelta: string }) => void,
  maxOutputTokens: number | undefined,
  trace?: CompletionTrace
) {
  let buffer = '',
    rawResponse = '',
    usage: ReturnType<typeof tokenUsage>,
    receipt: string | undefined,
    interrupted = false,
    truncated = false,
    done = false
  const consume = (line: string) => {
    if (!line.startsWith('data:')) return
    const payload = line.slice(5).trim()
    if (payload === '[DONE]') {
      done = true
      return
    }
    if (!payload) return
    const event = JSON.parse(payload)
    if (typeof event.id === 'string' && event.id) receipt ??= event.id
    const counts = tokenUsage(event.usage)
    if (counts) usage = counts
    const choice = event.choices?.[0]
    const finish = choice?.finish_reason
    trace?.identify(receipt)
    trace?.observe(finish, event.usage, !!counts)
    if (finish === 'length') {
      truncated = true
      trace?.fail('output_limit')
    }
    if (event.error || (finish != null && finish !== 'stop' && finish !== 'length')) {
      interrupted = true
      trace?.fail(event.error ? 'provider_error' : finish === 'content_filter' ? 'filtered' : 'incomplete')
    }
    if (truncated || interrupted) return
    const text = choice?.delta?.content
    if (typeof text === 'string' && text) {
      rawResponse += text
      if (rawResponse.length > 2_000_000) throw Error(`${label} 响应过长`)
      onDelta({ type: 'message_delta', textDelta: text })
    }
  }

  // Retain usage observed on a complete frame even if the final marker is
  // missing or transport fails. Never deliver a partial stream as success.
  try {
    if (!res.body) throw Error('响应体为空')
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop() ?? ''
      if (buffer.length > 2_000_000) throw Error(`${label} 响应过长`)
      for (const line of lines) {
        consume(line)
        if (done) break
      }
      if (done) break
    }
    if (!done && buffer) consume(buffer)
  } catch (error) {
    if (truncated) return outputLimit(label, maxOutputTokens, usage, receipt)
    trace?.fail(error instanceof SyntaxError ? 'invalid_json' : 'read_error')
    throw new CompletionResponseError(`${label} 输出中断`, usage, receipt)
  }
  if (truncated) return outputLimit(label, maxOutputTokens, usage, receipt)
  if (!done || interrupted) {
    trace?.fail('incomplete')
    throw new CompletionResponseError(`${label} 输出中断`, usage, receipt)
  }
  return { rawResponse, usage }
}
