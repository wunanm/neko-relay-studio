import { type TrustedAcp, nativeAcpTurn, relayRequested, relayPrompt } from '../shared/acpTurns.mts'
import type { NativeRequest } from '../shared/driver.d.mts'
import { acpHelp } from '../shared/acpDiscovery.mts'
import { acpTransport, type Transcript } from '../shared/acpTransport.mts'
import { hash } from '../shared/cliResult.mts'
import { configuredKimi, isolatedConfig, kimiEnvironment, loginVersion, prepareKimi } from './profile.mts'

type Request = {
  prompt: string
  signal: AbortSignal
  conversationScope?: string
  conversationChain?: Transcript
  bindAccount: (binding: { accountKey: string }) => boolean
  onDelta?: (delta: object) => void
  kind?: string
  images?: unknown[]
  tools?: unknown[]
  effectivePermissions?: { toolClasses?: string[] }
}
const notStarted = (reason: string) => ({ status: 'not_started', reason })
const connectionId = 'kimi-code-acp'
export function kimiCliAgents(
  env: NodeJS.ProcessEnv,
  check: typeof acpHelp = acpHelp,
  launch: typeof prepareKimi = prepareKimi,
  trusted?: TrustedAcp
) {
  const installation = configuredKimi(env)
  if (!installation) return []
  const { model, file } = installation
  const accountKey = loginVersion(installation)
  // No API key, automatic login, fallthrough to another provider or silent
  // account substitution. A changed login needs a fresh host binding.
  const current = () =>
    (trusted?.current() ?? true) && !!accountKey && loginVersion(installation) === accountKey
  const acp = acpTransport({
    source: 'native',
    discover: async () => {
      if (!current()) return
      await trusted?.verify()
      const help = await check(file, (cwd) => kimiEnvironment(env, cwd))
      if (!/\bkimi(?:\.exe)?\s+acp\b/i.test(help)) return
      const config = await isolatedConfig(installation)
      return {
        modes: trusted?.files ? (['relay', 'native'] as const) : trusted ? (['relay'] as const) : undefined,
        async prepare(cwd: string, mode?: 'relay' | 'native') {
          await trusted?.verify()
          if (!current()) throw Error('ACP 授权已变化。')
          return launch(installation, env, cwd, mode ? await isolatedConfig(installation, mode) : config)
        },
      }
    },
  })
  const health: { status: string; reason?: string; checkedAt?: string } = { status: 'checking' }
  const refresh = async () => {
    const loggedIn = current()
    const available = loggedIn && !!(await acp.probe())
    health.status = available ? 'available' : 'unavailable'
    health.checkedAt = new Date().toISOString()
    health.reason = available ? undefined : loggedIn ? 'CLI_FEATURE_MISSING' : 'CLI_LOGIN_REQUIRED'
    return health
  }
  async function run(request: Request) {
    const {
      kind,
      conversationScope,
      conversationChain,
      images,
      tools,
      effectivePermissions,
      signal,
      prompt,
      onDelta,
      bindAccount,
    } = request
    const relay = !!trusted && relayRequested(tools)
    if (
      kind !== 'consultation' ||
      !conversationScope ||
      !signal ||
      images?.length ||
      (tools?.length && !relay) ||
      effectivePermissions?.toolClasses?.length
    )
      return notStarted('KIMI_ACP_TEXT_ONLY')
    if (!current()) return notStarted('CONNECTION_CHANGED')
    const answer = await acp.run({
      model,
      scope: conversationScope,
      account: accountKey,
      chain: relay ? undefined : conversationChain,
      signal,
      current,
      ...(relay && { tools: { mode: 'relay' } }),
      prompt: relay ? relayPrompt(prompt) : prompt,
      onDelta,
      canSubmit: () => current() && !!accountKey && bindAccount({ accountKey }),
    })
    if (answer) return answer
    const reason =
      acp.status.rpcCode === -32000 ? 'CLI_LOGIN_REQUIRED' : (acp.status.reason ?? 'ACP_UNAVAILABLE')
    return notStarted(reason)
  }
  return [
    {
      agentId: 'kimi-code',
      displayName: 'Kimi Code',
      providerId: 'kimi-code',
      modelId: model,
      connectionId,
      accessMode: 'cli_session',
      explicit: true,
      structuredConversation: !!trusted,
      acpRelay: !!trusted,
      ...(trusted?.files && {
        acpFiles: true,
        runNative: (request: NativeRequest) => nativeAcpTurn(acp, request, model, accountKey, current),
      }),
      metered: true,
      connection: {
        connectionId,
        accountKey,
        configVersion: hash(JSON.stringify([file, model, accountKey])),
      },
      capabilities: {
        acp: acp.status,
        tags: ['text'],
        inputTypes: ['text'],
        tools: trusted?.files ? ['read', 'edit'] : [],
        skills: [],
        cancelMode: 'best_effort',
      },
      health,
      prepare: refresh,
      preparePlanning: refresh,
      current,
      run,
      closeTransport: acp.close,
      invalidateTransport: acp.invalidate,
    },
  ]
}
