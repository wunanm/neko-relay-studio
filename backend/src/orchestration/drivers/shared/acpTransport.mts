import { acpPool } from '../../../acpPool.mjs'
import { acpFailure } from '../../../acpSession.mjs'
import { bindAcpModel } from './acpSessionConfig.mjs'

export type Transcript = { before: string; prompt: string; after: (text: string) => string }
export type Consultation = {
  scope: string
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
export type Launch = { configure?: typeof bindAcpModel; prepare: (cwd: string) => Promise<Program> }
export type TransportOptions = {
  discover: () => Promise<Launch | undefined>
  source: 'native' | 'adapter'
  idleMs?: number
  cooldownMs?: number
  enabled?: boolean
  timeoutMs?: number
  initializeTimeoutMs?: number
}
// Scope = host installation × model × account × conversation. There is no
// global process shared across providers. Returning undefined proves that no
// prompt was submitted; every ambiguous or interrupted write is terminal.
export function acpTransport({
  discover,
  source,
  idleMs = 60000,
  cooldownMs = 60000,
  enabled = true,
  timeoutMs = 4500,
  initializeTimeoutMs,
}: TransportOptions) {
  const pool = acpPool({ idleMs })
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
  async function run(request: Consultation) {
    const { model, signal, scope, prompt, account, chain, onDelta } = request
    if (!scope || !enabled) return
    const owner = version
    const program = await probe()
    const active = () => !closed && owner === version && !signal.aborted
    const canSubmit = () => active() && request.canSubmit()
    if (!active()) return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
    if (!program) return
    try {
      const answer = await pool.run(owner, JSON.stringify([model, account, scope]), program, {
        signal,
        onDelta,
        handoffPrompt: prompt,
        profile: {
          model,
          chain,
          configure: program.configure ?? bindAcpModel,
          timeoutMs,
          initializeTimeoutMs,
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
    status,
    invalidate,
    async close() {
      closed = true
      await pool.close()
    },
  }
}
