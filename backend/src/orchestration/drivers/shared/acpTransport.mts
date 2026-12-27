import { mkdtemp, realpath } from 'node:fs/promises'
import path from 'node:path'
import { type AcpFileGrant, prepareAcpFiles } from '../../../acpFiles.mts'
import type { AcpProgram, TurnReply } from '../../../acpSession.mts'
type Result = {
  status: 'succeeded' | 'unknown' | 'not_started'
  summary?: string
  usage?: TurnReply['usage']
  toolCalls?: TurnReply['toolCalls']
  transport?: 'acp'
  reason?: string
}
import { acpPool } from '../../../acpPool.mts'
import { acpFailure } from '../../../acpSession.mts'
import { bindAcpModel } from './acpSessionConfig.mts'

export type Transcript = { before: string; prompt: string; after: (text: string) => string }
type Grant = { mode: 'relay' } | { mode: 'native'; grant: AcpFileGrant }
export type Consultation = {
  tools?: Grant
  current?: () => boolean
  scope: string
  seat?: string
  model: string
  prompt: string
  signal: AbortSignal
  chain?: Transcript
  account?: string
  onDelta?: (delta: object) => void
  canSubmit: () => boolean
}
export type Program = {
  file: string
  args: string[]
  env: NodeJS.ProcessEnv
  workspace?: string
  denyLocalTools?: boolean
  sessionMeta?: object
  fileServer?: boolean
}
export type Launch = {
  configure?: typeof bindAcpModel
  modes?: readonly Grant['mode'][]
  prepare: (cwd: string, mode?: Grant['mode']) => Promise<Program>
  shared?: { binary: string; prepareSession: (cwd: string) => Promise<string> }
}
export type TransportOptions = {
  discover: () => Promise<Launch | undefined>
  source: 'native' | 'adapter'
  idleMs?: number
  cooldownMs?: number
  enabled?: boolean
  timeoutMs?: number
  initializeTimeoutMs?: number
}
function restrictedProgram(launch: Launch, tools: Grant, signal: AbortSignal, current: () => boolean) {
  return {
    async prepare(cwd: string): Promise<AcpProgram> {
      const result = await launch.prepare(cwd, tools.mode)
      signal.throwIfAborted()
      if (!current()) throw Object.assign(Error('ACP 授权已变更。'), { code: 'ACP_REVOKED' })
      if (tools.mode === 'relay') return { ...result, authority: { mode: 'relay', current } }
      const folder = await realpath(await mkdtemp(path.join(cwd, 'files-')))
      const files = await prepareAcpFiles(tools.grant, folder, signal)
      if (!current()) {
        files.close()
        throw Object.assign(Error('ACP 授权已变更。'), { code: 'ACP_REVOKED' })
      }
      // The trusted driver gets a disposable workspace with no source checkout.
      return {
        ...result,
        workspace: folder,
        authority: { mode: 'native', current, files, mcp: result.fileServer },
      }
    },
  }
}
// Only a trusted driver with per-session workspaces can share an account-bound
// process across seats. Returning undefined proves that no
// prompt was submitted; every ambiguous or interrupted write is terminal.
export function acpTransport({
  discover,
  source,
  idleMs,
  cooldownMs = 60000,
  enabled = true,
  timeoutMs = 4500,
  initializeTimeoutMs,
}: TransportOptions) {
  const pool = acpPool({ idleMs })
  const warming = new Map<string, Promise<boolean>>()
  let lifetime = new AbortController()
  let version = {},
    closed = false,
    pausedUntil = 0,
    launch: Promise<Launch | undefined> | undefined
  const status = {
    source,
    protocol: 'acp',
    state: enabled ? 'unchecked' : 'disabled',
    reason: undefined,
    rpcCode: undefined,
  }
  function pause(error?: ReturnType<typeof acpFailure>) {
    Object.assign(status, {
      state: 'fallback',
      reason: error?.rpcCode === -32000 ? 'ACP_AUTH_REQUIRED' : (error?.code ?? 'ACP_UNAVAILABLE'),
      rpcCode: error?.rpcCode,
    })
    // An overloaded handshake or a model-specific rejection must not silence
    // unrelated consultations on other models for the next minute.
    if (!error || error.rpcCode === -32000 || error.code === 'ENOENT') {
      pausedUntil = Date.now() + cooldownMs
      launch = undefined
    }
  }
  async function probe() {
    if (closed || !enabled || Date.now() < pausedUntil) return
    const marker = version
    launch ??= Promise.resolve().then(discover)
    try {
      const program = await launch
      if (marker !== version || closed) return
      if (!program) pause(undefined)
      else if (status.state !== 'connected')
        Object.assign(status, { state: 'detected', reason: undefined, rpcCode: undefined })
      return program
    } catch {
      if (marker === version) pause(undefined)
    }
  }
  function processKey(
    program: Launch,
    { model, account, seat, scope }: Pick<Consultation, 'model' | 'account' | 'seat' | 'scope'>
  ) {
    if (program.shared && account) return JSON.stringify(['shared', program.shared.binary, account])
    return JSON.stringify(['isolated', model, account, seat || scope])
  }
  function profile(program: Launch, model: string) {
    return {
      model,
      prepareSession: program.shared?.prepareSession,
      configure: program.configure ?? bindAcpModel,
      timeoutMs,
      initializeTimeoutMs,
    }
  }
  async function warm(seat: string, model: string, account?: string) {
    if (!seat || !enabled || process.env.NEKO_ACP_REUSE === '0') return false
    const owner = version
    const program = await probe()
    if (!program || closed || owner !== version) return false
    const key = processKey(program, { scope: seat, model, account })
    if (warming.has(key) || warming.size >= 2) return false
    const ready = pool
      .warm(program, key, program, profile(program, model), lifetime.signal)
      .catch((caught: unknown) => {
        if (!closed && owner === version) pause(acpFailure(caught))
        return false
      })
      .finally(() => {
        if (warming.get(key) === ready) warming.delete(key)
      })
    warming.set(key, ready)
    return ready
  }
  async function awaitWarm(ready: Promise<boolean>, signal: AbortSignal) {
    const cancelled = Promise.withResolvers<void>()
    const abort = () => cancelled.resolve()
    signal.addEventListener('abort', abort, { once: true })
    try {
      await Promise.race([ready, cancelled.promise])
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
  function interrupted(caught: unknown, active: () => boolean, tools?: Grant): Result | undefined {
    const error = acpFailure(caught)
    if (error.submitted !== false) {
      Object.assign(status, { state: 'uncertain', reason: error.code, rpcCode: error.rpcCode })
      return { status: 'unknown', reason: error.code ?? 'ACP_UNCONFIRMED', transport: 'acp' }
    }
    if (!active() || error.code === 'ACP_REVOKED')
      return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
    pause(error)
    if (tools) return { status: 'not_started', reason: error.code ?? 'ACP_TOOL_UNAVAILABLE' }
  }
  async function run(request: Consultation): Promise<Result | undefined> {
    const { model, scope, prompt, chain, onDelta, tools } = request
    const signal = tools ? AbortSignal.any([request.signal, lifetime.signal]) : request.signal
    if (!scope || !enabled) return
    const owner = version
    const program = await probe()
    const active = () => !closed && owner === version && !signal.aborted && (request.current?.() ?? true)
    const canSubmit = () => active() && request.canSubmit()
    if (!active()) return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
    if (!program) return
    if (tools && (!program.modes?.includes(tools.mode) || program.shared))
      return { status: 'not_started', reason: 'ACP_TOOL_UNAVAILABLE' }
    // Do not borrow a warm process or allow tool turns into the reuse pool.
    const key = tools ? undefined : processKey(program, request)
    const ready = key && warming.get(key)
    if (ready) {
      await awaitWarm(ready, signal)
      if (!active()) return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
      if (Date.now() < pausedUntil) return
    }
    try {
      const isolated = tools ? restrictedProgram(program, tools, signal, active) : program
      const answer = await pool.run(program, key, isolated, {
        signal,
        onDelta: tools ? undefined : onDelta,
        handoffPrompt: prompt,
        profile: {
          ...profile(program, model),
          scope,
          chain: tools ? undefined : chain,
          canSubmit,
        },
      })
      Object.assign(status, { state: 'connected', reason: undefined, rpcCode: undefined })
      return {
        status: 'succeeded',
        summary: answer.rawResponse,
        usage: answer.usage,
        transport: 'acp',
        ...(answer.toolCalls && { toolCalls: answer.toolCalls }),
      }
    } catch (caught) {
      return interrupted(caught, active, tools)
    }
  }
  function invalidate() {
    version = {}
    lifetime.abort()
    lifetime = new AbortController()
    warming.clear()
    launch = undefined
    pausedUntil = 0
    pool.retain(() => false)
    Object.assign(status, {
      state: enabled ? 'unchecked' : 'disabled',
      reason: undefined,
      rpcCode: undefined,
    })
  }
  return {
    run,
    probe,
    warm,
    status,
    invalidate,
    async close() {
      closed = true
      lifetime.abort()
      await Promise.allSettled([pool.close(), ...warming.values()])
    },
  }
}
