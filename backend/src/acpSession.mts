import { spawn } from 'node:child_process'
import { objectArgument, toolMessage } from './acpJson.mts'
import { type AcpAuthority, toolSession } from './acpTools.mts'
import type { McpCapabilities, ToolCalls } from './acpRelay.mts'

export type AcpReply = {
  protocolVersion?: number
  agentInfo?: { name?: string }
  agentCapabilities?: { sessionCapabilities?: { close?: object }; mcpCapabilities?: McpCapabilities }
  sessionId?: string
  configOptions?: {
    id: string
    currentValue: string
    category?: string
    options?: { value?: string; options?: { value: string }[] }[]
  }[]
  models?: { currentModelId: string; availableModels?: { modelId: string }[] }
  stopReason?: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
    cachedReadTokens?: number
    cachedWriteTokens?: number
    thoughtTokens?: number
    totalTokens?: number
  }
}
export type AcpProgram = {
  file: string
  args: string[]
  env?: NodeJS.ProcessEnv
  denyLocalTools?: boolean
  workspace?: string
  authority?: AcpAuthority
  sessionMeta?: object
}
export type AcpProfile = {
  model: string
  scope?: string
  prepareSession?: (cwd: string) => Promise<string>
  chain?: { before: string; prompt: string; after: (text: string) => string }
  configure: (
    rpc: (method: string, params: object) => Promise<AcpReply>,
    reply: AcpReply,
    model: string
  ) => Promise<void>
  timeoutMs?: number
  initializeTimeoutMs?: number
  canSubmit?: () => boolean
}
export type AcpRequest = {
  signal: AbortSignal
  onDelta?: (event: { type: string; textDelta: string }) => void
  handoffPrompt?: string
  probe?: boolean
  prewarm?: boolean
  profile?: AcpProfile
}
type Update = {
  sessionId?: string
  update?: { sessionUpdate: string; content?: { type?: string; text?: unknown } }
}
type Frame = {
  jsonrpc: string
  id?: number | string
  method?: string
  params?: Update
  error?: { code?: number }
  result?: AcpReply
}
function isFrame(value: unknown): value is Frame {
  if (!objectArgument(value) || value.jsonrpc !== '2.0') return false
  const { method, id, result, error, params } = value
  if (id != null && typeof id !== 'string' && !Number.isSafeInteger(id)) return false
  if (method !== undefined)
    return (
      typeof method === 'string' &&
      !!method &&
      result === undefined &&
      error === undefined &&
      (params === undefined || objectArgument(params))
    )
  return (
    id != null &&
    (objectArgument(error) ? result === undefined : !error && (result == null || objectArgument(result)))
  )
}
export function acpFailure(value: unknown) {
  const error = value instanceof Error ? value : Error('ACP 连接异常。')
  return {
    error,
    code: 'code' in error && typeof error.code === 'string' ? error.code : undefined,
    rpcCode: 'rpcCode' in error && typeof error.rpcCode === 'number' ? error.rpcCode : undefined,
    submitted: 'submitted' in error && typeof error.submitted === 'boolean' ? error.submitted : undefined,
  }
}
export type TurnReply =
  | { name: string; rawResponse?: never; usage?: never; toolCalls?: never }
  | { name?: never; rawResponse: string; usage?: ReturnType<typeof acpUsage>; toolCalls?: ToolCalls }
export function acpUsage(usage?: AcpReply['usage']) {
  const valid = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  if (!usage || !valid(usage.inputTokens) || !valid(usage.outputTokens)) return
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    ...(valid(usage.cachedReadTokens) && { cacheRead: usage.cachedReadTokens }),
    ...(valid(usage.cachedWriteTokens) && { cacheWrite: usage.cachedWriteTokens }),
    ...(valid(usage.thoughtTokens) && { thinking: usage.thoughtTokens }),
    ...(valid(usage.totalTokens) && { reportedTotal: usage.totalTokens }),
  }
}
function failure(code: string, message: string, rpcCode: number | undefined = undefined) {
  return Object.assign(Error(message), { code, rpcCode })
}

// A connection owns exactly one stdio reader and allows one request at a time.
// Generic extensions get a new session. Driver consultations resume only when the
// host confirms exact transcript continuity. Privileged turns are single-use.
export function acpConnection(
  { file, args, env = undefined, denyLocalTools = false, authority, sessionMeta }: AcpProgram,
  cwd: string
) {
  const tools = authority && toolSession(authority)
  let mcpServers: object[] = []
  const child = spawn(file, args, {
    cwd,
    env,
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  let sequence = 0,
    pending:
      | undefined
      | {
          method: string
          id: number
          resolve: (reply: AcpReply) => void
          reject: (error: unknown) => void
        },
    failed: Error | undefined,
    info: { name: string },
    active:
      | undefined
      | {
          text: string
          onDelta?: (event: { type: string; textDelta: string }) => void
          session?: string
          textOnly: boolean
        },
    buffer = ''
  const sessions = new Set<string>()
  let previous:
      | undefined
      | { id: string; model: string; cwd: string; scope?: string; after?: string; empty: boolean },
    turns = 0,
    canClose = false
  const exited = new Promise((resolve) => child.once('close', () => resolve(undefined)))
  function stop(error: Error = failure('ACP_CLOSED', 'ACP 连接已关闭')) {
    if (failed) return
    failed = error
    tools?.close()
    pending?.reject(error)
    pending = undefined
    child.stdin.destroy()
    child.stdout.destroy()
    if (child.exitCode === null && !child.killed) {
      child.kill()
      const force = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL')
      }, 1500)
      force.unref()
      exited.then(() => clearTimeout(force))
    }
  }
  function send(data: object) {
    if (failed) throw failed
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...data })}\n`)
  }
  function rpc(method: string, params: object) {
    if (pending) throw failure('ACP_BUSY', '上一条 ACP 请求未完成。')
    if (failed) throw failed
    return new Promise<AcpReply>((resolve, reject) => {
      pending = { method, id: ++sequence, resolve, reject }
      send({ method, params, id: sequence })
    })
  }
  function update(params?: Update) {
    // A prepared session has never received a prompt. Discard unsolicited output.
    if (
      previous?.empty &&
      previous.id === params?.sessionId &&
      ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(
        params.update?.sessionUpdate ?? ''
      )
    ) {
      stop(failure('ACP_PROTOCOL_ERROR', 'ACP 预热会话意外返回消息。'))
      return
    }
    if (!active?.session || active.session !== params?.sessionId || pending?.method !== 'session/prompt')
      return
    const item = params.update
    if (active.textOnly && ['tool_call', 'tool_call_update'].includes(item?.sessionUpdate ?? '')) {
      stop(failure('ACP_UNEXPECTED_TOOL', '咨询不允许使用工具。'))
      return
    }
    if (item?.sessionUpdate !== 'agent_message_chunk' || item.content?.type !== 'text') return
    const delta = item.content.text
    if (typeof delta !== 'string' || active.text.length + delta.length > 2_000_000) throw Error()
    active.text += delta
    active.onDelta?.({ type: 'message_delta', textDelta: delta })
  }
  function frame(message: Frame) {
    if (message.jsonrpc !== '2.0') throw Error()
    if (message.method && message.id != null) {
      if (tools) return tools.respond(message.id, message.method, message.params, send)
      send(
        message.method === 'session/request_permission'
          ? { id: message.id, result: { outcome: { outcome: 'cancelled' } } }
          : { id: message.id, error: { code: -32601, message: 'Unsupported' } }
      )
    } else if (message.method === 'session/update') {
      update(message.params)
    } else if (!message.method && pending && message.id === pending.id) {
      const request = pending
      pending = undefined
      if (message.error) {
        const code = Number.isSafeInteger(message.error.code) ? message.error.code : undefined
        request.reject(failure('ACP_RPC_ERROR', `ACP 请求失败 ${code ?? ''}`, code))
      } else if (message.result !== undefined) request.resolve(message.result)
      else request.reject(failure('ACP_PROTOCOL_ERROR', 'ACP 响应缺少结果。'))
    }
  }
  const broken = () => stop(failure('ACP_DISCONNECTED', 'ACP 进程已结束。'))
  child.once('error', broken)
  child.stdin.on('error', broken)
  child.stdout.on('error', broken)
  child.once('close', broken)
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    try {
      buffer += chunk
      if (buffer.length > 4000000) throw Error()
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines)
        if (line.trim()) {
          const decoded: unknown = tools ? toolMessage(line) : JSON.parse(line)
          if (!isFrame(decoded)) throw Error('Malformed frame')
          frame(decoded)
        }
    } catch {
      stop(failure('ACP_PROTOCOL_ERROR', 'ACP 数据格式或长度异常。'))
    }
  })
  async function initialize() {
    if (info) return info
    // Kimi delegates these calls only when advertised. The host declines each one
    // instead of letting its default local terminal and filesystem handle them.
    const clientCapabilities =
      denyLocalTools || tools ? { terminal: true, fs: { readTextFile: true, writeTextFile: true } } : {}
    const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities })
    if (init?.protocolVersion !== 1) throw failure('ACP_PROTOCOL_ERROR', '需要 ACP v1。')
    if (tools) mcpServers = await tools.configure(init.agentCapabilities?.mcpCapabilities)
    canClose = !!init.agentCapabilities?.sessionCapabilities?.close
    info = { name: String(init.agentInfo?.name || '已连接').slice(0, 80) }
    return info
  }
  async function sessionFor(workspacePath: string, profile?: AcpProfile) {
    const chain = profile?.chain
    if (previous && profile && previous.model === profile.model && previous.cwd === workspacePath) {
      if (previous.empty) return { id: previous.id, prompt: undefined }
      if (chain && previous.scope === profile.scope && previous.after === chain.before)
        return { id: previous.id, prompt: chain.prompt }
    }
    if (previous && canClose) await rpc('session/close', { sessionId: previous.id })
    previous = undefined
    const directory = profile?.prepareSession ? await profile.prepareSession(workspacePath) : workspacePath
    const session = await rpc('session/new', {
      cwd: directory,
      mcpServers,
      ...(sessionMeta && { _meta: sessionMeta }),
    })
    const id = session?.sessionId
    if (typeof id !== 'string' || !id || id.length > 1024)
      throw failure('ACP_PROTOCOL_ERROR', '未创建 ACP 会话。')
    if (sessions.has(id)) throw failure('ACP_RECYCLED_SESSION', 'ACP 未分配独立会话。')
    sessions.add(id)
    if (profile) {
      previous = { id, model: profile.model, cwd: workspacePath, empty: true }
      await profile.configure(rpc, session, profile.model)
    }
    return { id, prompt: undefined }
  }
  function handshake(profile?: AcpProfile) {
    // Only a fresh process can earn a separate initialization budget.
    // Neither a reused connection nor a config RPC can renew that budget.
    const initializeMs = !info ? profile?.initializeTimeoutMs : undefined
    const sessionMs = profile?.timeoutMs ?? 5000
    const timeout = () => failure('ACP_HANDSHAKE_TIMEOUT', 'ACP 握手超时。')
    const expire = () => stop(timeout())
    let deadline = performance.now() + (initializeMs ?? sessionMs)
    let preflight = profile && setTimeout(expire, initializeMs ?? sessionMs)
    return {
      initialized() {
        if (initializeMs === undefined) return
        const now = performance.now()
        if (now >= deadline) throw timeout()
        clearTimeout(preflight)
        deadline = now + sessionMs
        preflight = setTimeout(expire, sessionMs)
      },
      ready() {
        clearTimeout(preflight)
        if (profile && performance.now() >= deadline) throw timeout()
      },
      clear() {
        clearTimeout(preflight)
      },
    }
  }
  function validateTurn(probe: boolean, prewarm: boolean, profile?: AcpProfile) {
    if (tools && (probe || prewarm || !profile?.canSubmit || sessions.size || turns))
      throw failure('ACP_REVOKED', '工具会话仅可执行一次。')
    if (active) throw failure('ACP_BUSY', 'ACP 正在处理另一轮。')
  }
  async function turn({
    workspacePath,
    signal,
    onDelta,
    handoffPrompt,
    probe = false,
    prewarm = false,
    profile = undefined,
  }: AcpRequest & { workspacePath: string }): Promise<TurnReply> {
    validateTurn(probe, prewarm, profile)
    const cancel = () =>
      stop(
        failure(
          signal.reason?.name === 'TimeoutError' ? 'ACP_TIMEOUT' : 'ACP_CANCELLED',
          signal.reason?.name === 'TimeoutError' ? 'ACP timeout' : 'ACP 请求已取消。'
        )
      )
    signal.throwIfAborted()
    signal.addEventListener('abort', cancel, { once: true })
    active = { text: '', onDelta, session: undefined, textOnly: !!profile && !tools }
    const budget = handshake(profile)
    let submitted = false
    try {
      const hello = await initialize()
      if (probe) return hello
      signal.throwIfAborted()
      budget.initialized()
      const { id: session, prompt } = await sessionFor(workspacePath, profile)
      signal.throwIfAborted()
      budget.ready()
      if (failed) throw failed
      if (prewarm) return hello
      active.session = session
      if (profile?.canSubmit && !profile.canSubmit()) throw failure('ACP_REVOKED', '连接已更改。')
      signal.throwIfAborted()
      if (failed) throw failed
      if (typeof (prompt ?? handoffPrompt) !== 'string')
        throw failure('ACP_PROMPT_REQUIRED', '缺少咨询内容。')
      if (previous) previous.empty = false
      tools?.bind(session)
      submitted = true
      turns++
      const result = await rpc('session/prompt', {
        sessionId: session,
        prompt: [{ type: 'text', text: prompt ?? handoffPrompt }],
      })
      if (result?.stopReason !== 'end_turn' || (!tools && !active.text.trim()))
        throw failure('ACP_INCOMPLETE', 'ACP 未正常完成本轮。')
      if (previous && profile) {
        previous.scope = profile.scope
        previous.after =
          profile.chain && active.text.length <= 32000 ? profile.chain.after(active.text) : undefined
      }
      const toolCalls = await tools?.finish(active.text)
      return { rawResponse: active.text, usage: acpUsage(result.usage), ...(toolCalls && { toolCalls }) }
    } catch (caught) {
      const { error } = acpFailure(caught)
      stop(error)
      throw Object.assign(error, { submitted })
    } finally {
      tools?.close()
      budget.clear()
      active = undefined
      signal.removeEventListener('abort', cancel)
    }
  }
  return {
    turn,
    exited,
    usable: () => !tools && !active && !failed && sessions.size < 16 && turns < 16,
    close: () => {
      stop()
      return exited
    },
  }
}
