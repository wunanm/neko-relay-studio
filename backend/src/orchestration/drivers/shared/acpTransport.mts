import { acpPool } from '../../../acpPool.mts'
import { acpFailure } from '../../../acpSession.mts'
import { bindAcpModel } from './acpSessionConfig.mts'

export type Transcript = { before: string; prompt: string; after: (text: string) => string }
export type Consultation = {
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
}
export type Launch = {
  configure?: typeof bindAcpModel
  prepare: (cwd: string) => Promise<Program>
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
  async function run(request: Consultation) {
    const { model, signal, scope, prompt, chain, onDelta } = request
    if (!scope || !enabled) return
    const owner = version
    const program = await probe()
    const active = () => !closed && owner === version && !signal.aborted
    const canSubmit = () => active() && request.canSubmit()
    if (!active()) return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
    if (!program) return
    const key = processKey(program, request)
    const ready = warming.get(key)
    if (ready) {
      const cancelled = Promise.withResolvers<void>()
      const abort = () => cancelled.resolve()
      signal.addEventListener('abort', abort, { once: true })
      await Promise.race([ready, cancelled.promise])
      signal.removeEventListener('abort', abort)
      if (!active()) return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
      if (Date.now() < pausedUntil) return
    }
    try {
      const answer = await pool.run(program, key, program, {
        signal,
        onDelta,
        handoffPrompt: prompt,
        profile: {
          ...profile(program, model),
          scope,
          chain,
          canSubmit,
        },
      })
      Object.assign(status, { state: 'connected', reason: undefined, rpcCode: undefined })
      return { status: 'succeeded', summary: answer.rawResponse, usage: answer.usage, transport: 'acp' }
    } catch (caught) {
      const error = acpFailure(caught)
      if (error.submitted !== false) {
        Object.assign(status, { state: 'uncertain', reason: error.code, rpcCode: error.rpcCode })
        return { status: 'unknown', reason: error.code ?? 'ACP_UNCONFIRMED', transport: 'acp' }
      }
      if (!active() || error.code === 'ACP_REVOKED')
        return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
      pause(error)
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
