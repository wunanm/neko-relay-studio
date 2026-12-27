export type RunCli = (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr?: string }>
type CliDriver = typeof import('../claude/cli.mts').cli | typeof import('../opencode/cli.mts').cli

import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { cliCapabilities } from '../cliContract.mts'
import { type TrustedAcp, relayRequested, nativeAcpTurn, relayPrompt } from './acpTurns.mts'
import type { NativeRequest } from './driver.d.mts'
import { acpTransport } from './acpTransport.mts'

// Only the local host supplies executables and models. Neither an API caller,
// model output nor a repository may add arguments, environment or cwd.
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/
export function validCliModel(driver: { modelParts: number }, model: string) {
  return (
    typeof model === 'string' &&
    model.split('/').length === driver.modelParts &&
    model.split('/').every((part) => identifier.test(part))
  )
}
function profile(driver: CliDriver, env: NodeJS.ProcessEnv, cwd: string) {
  const keep = [
    'PATH',
    'SystemRoot',
    'WINDIR',
    'USERPROFILE',
    'HOME',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_DATA_HOME',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'SSL_CERT_FILE',
    ...driver.keep,
  ]
  const clean = Object.fromEntries(keep.filter((k) => env[k]).map((k) => [k, env[k]]))
  return { ...clean, NO_COLOR: '1', CI: 'true', TEMP: cwd, TMP: cwd, TMPDIR: cwd, ...driver.environment(cwd) }
}

import { hash } from './cliResult.mts'

export function buildCli(
  driver: CliDriver,
  env: NodeJS.ProcessEnv,
  execute: (
    exe: string,
    args: string[],
    options: Parameters<typeof import('../../projectProcess.mts').command>[2]
  ) => Promise<{ exitCode: number; stdout: string; stderr?: string }>,
  binding?: TrustedAcp
) {
  const { id, displayName, providerId } = driver
  const prefix = `NEKO_${id.toUpperCase()}_`
  if (env[`${prefix}ENABLED`] !== '1') return
  const exe = env[`${prefix}EXECUTABLE`] || '',
    model = env[`${prefix}MODEL`] || ''
  const conn = `${id}-cli`
  const valid =
    path.isAbsolute(exe) &&
    (process.platform !== 'win32' || /\.exe$/i.test(exe)) &&
    validCliModel(driver, model)
  let pending: Promise<{ status: string; reason?: string; checkedAt?: string }> | undefined,
    account: string | null,
    legacy = false
  const trusted = id === 'claude' && binding?.adapter ? binding : undefined
  const acp = acpTransport({
    source: driver.acpSource,
    enabled: env.NEKO_NATIVE_ACP !== '0' && env[`${prefix}ACP`] !== '0',
    discover: () => driver.detectAcp(exe, env, (cwd: string) => profile(driver, env, cwd), trusted),
  })
  function invalidTools(tools: object[] | undefined, kind?: string, scope?: string) {
    return trusted && tools?.length && (!relayRequested(tools) || kind !== 'consultation' || !scope)
  }
  const agent = {
    invalidateTransport: acp.invalidate,
    closeTransport: acp.close,
    agentId: id,
    displayName,
    providerId,
    modelId: model || '未配置',
    connectionId: conn,
    accessMode: 'cli_session',
    explicit: true,
    structuredConversation: !!trusted,
    acpRelay: !!trusted,
    ...(trusted?.files && {
      acpFiles: true,
      runNative: async (request: NativeRequest): Promise<import('../../native.mts').NativeStepResult> => {
        const approved = account
        const health = await refresh(true)
        if (health.status !== 'available') return { status: 'not_started', reason: health.reason }
        if (approved && approved !== account) return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
        const live = account
        return nativeAcpTurn(
          acp,
          request,
          model,
          live ?? undefined,
          () => trusted.current() && live === account
        )
      },
    }),
    connection: {
      connectionId: conn,
      configVersion: hash(JSON.stringify([exe, model])),
      accountKey: null as string | null,
    },
    capabilities: {
      acp: acp.status,
      tags: ['text'],
      inputTypes: ['text'],
      tools: trusted?.files ? ['read', 'edit'] : [],
      skills: [],
      cancelMode: 'best_effort',
    },
    health: { status: 'checking' } as { status: string; reason?: string; checkedAt?: string },
    prepare: refresh,
    preparePlanning: refresh,

    async run({
      signal,
      bindAccount,
      prompt,
      images,
      timeoutMs,
      connection,
      conversationScope,
      conversationChain,
      onDelta,
      kind,
      tools,
    }: {
      tools?: object[]
      prompt: string
      bindAccount: (account: { accountKey: string | null }) => boolean
      signal?: AbortSignal
      kind?: string
      conversationScope?: string
      conversationChain?: import('./acpTransport.mts').Transcript
      onDelta?: (chunk: object) => void
      images?: string[]
      timeoutMs?: number
      connection?: { accountKey?: string; configVersion?: string }
    }) {
      const relay = !!trusted && relayRequested(tools)
      if (invalidTools(tools, kind, conversationScope))
        return { status: 'not_started', reason: 'ACP_TOOL_UNAVAILABLE' }
      if (signal?.aborted || images?.length || !valid)
        return { status: 'not_started', reason: 'CLI_NOT_READY' }
      const expected = connection?.accountKey ?? account
      const health = await refresh(true)
      if (health.status !== 'available') return { status: 'not_started', reason: health.reason }
      if (
        (expected && expected !== account) ||
        (connection?.configVersion && connection.configVersion !== agent.connection.configVersion)
      )
        return { status: 'not_started', reason: 'CONNECTION_CHANGED' }
      const approved = account
      if (kind === 'consultation' && conversationScope && signal && account) {
        const answer = await acp.run({
          scope: conversationScope,
          chain: relay ? undefined : conversationChain,
          signal,
          prompt: relay ? relayPrompt(prompt) : prompt,
          current: () => approved === account && (trusted?.current() ?? true),
          ...(relay && { tools: { mode: 'relay' } }),
          onDelta,
          account,
          model,
          canSubmit: () => approved === account && bindAccount({ accountKey: approved }),
        })
        if (answer) return answer
      }
      if (relay || (trusted && kind === 'consultation'))
        return { status: 'not_started', reason: acp.status.reason ?? 'ACP_UNAVAILABLE' }
      if (signal?.aborted || account !== approved || !bindAccount({ accountKey: account }))
        return { status: 'not_started', reason: 'EXECUTION_INTERRUPTED' }
      return runOnce(prompt, signal, timeoutMs)
    },
  }
  async function runOnce(prompt: string, signal?: AbortSignal, timeoutMs?: number) {
    let started = false,
      closed = false,
      dir: string | undefined
    try {
      dir = await mkdtemp(path.join(tmpdir(), 'neko-cli-'))
      const args = driver.args(model, legacy)
      const data = await execute(exe, args, {
        cwd: dir,
        env: profile(driver, env, dir),
        signal,
        input: prompt,
        limit: 2 * 1024 * 1024,
        timeout: Math.max(1, Math.min(timeoutMs || 180000, 1800000)),
        onSpawn() {
          started = true
        },
        onClose() {
          closed = true
        },
      })
      if (data.exitCode !== 0) return { status: 'unknown', reason: 'CLI_UNCONFIRMED' }
      try {
        return { status: 'succeeded', ...driver.result(data.stdout, model) }
      } catch {
        return { status: 'unknown', reason: 'CLI_INVALID_RESULT' }
      }
    } catch {
      if (!started)
        return {
          status: 'not_started',
          reason: signal?.aborted ? 'EXECUTION_INTERRUPTED' : 'CLI_NOT_READY',
        }
      return { status: 'unknown', reason: 'CLI_INTERRUPTED', ...(closed ? { cliExited: true } : {}) }
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  }
  async function probe() {
    let dir: string | undefined
    const mark = (reason: string | undefined = undefined) => {
      agent.health = {
        status: reason ? 'unavailable' : 'available',
        reason,
        checkedAt: new Date().toISOString(),
      }
      return agent.health
    }
    try {
      if (!valid || !(await lstat(exe)).isFile()) return mark('CLI_NOT_READY')
      dir = await mkdtemp(path.join(tmpdir(), 'neko-cli-probe-'))
      const opts = { cwd: dir, env: profile(driver, env, dir), timeout: 8500, limit: 512 * 1024 }
      const run = (args: string[]) => execute(exe, args, opts)
      const help = await run(driver.help)
      const flags = new Set(`${help.stdout}\n${help.stderr ?? ''}`.match(/--[a-zA-Z-]+/g))
      const required = driver.required
      if (help.exitCode !== 0 || required.some((flag: string) => !flags.has(flag)))
        return mark('CLI_FEATURE_MISSING')
      const session = await driver.authenticate(run, flags, model, env)
      if ('reason' in session) return mark(session.reason)
      legacy = session.legacy
      account = agent.connection.accountKey = session.account
      return mark()
    } catch {
      return mark('CLI_NOT_READY')
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    }
  }
  function refresh(force = false) {
    if (force !== true && agent.health.checkedAt && Date.now() - Date.parse(agent.health.checkedAt) < 30000)
      return Promise.resolve(agent.health)
    pending ??= probe().finally(() => {
      pending = undefined
    })
    return pending
  }
  Object.assign(agent.capabilities, cliCapabilities(agent))
  return agent
}
