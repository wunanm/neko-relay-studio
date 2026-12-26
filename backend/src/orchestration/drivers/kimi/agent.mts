import { hash } from '../shared/cliResult.mjs'
import { completion } from '../shared/completion.mjs'
import { textAgent } from '../shared/text.mjs'
import { kimiReady, runKimi } from './cli.mjs'

// The desktop binding obtains a credential only for this request. Never set
// process.env or pass it to a CLI, model profile, or another provider.
export function desktopKimi({
  model,
  accountKey,
  revision,
  current,
  getToken,
}: {
  model: string
  accountKey: string
  revision: string
  current: () => boolean
  getToken: () => Promise<string | undefined> | string | undefined
}) {
  const agent = textAgent({
    agentId: 'kimi',
    providerId: 'moonshot',
    displayName: 'Kimi',
    modelId: model,
    connection: { connectionId: 'moonshot-direct', configVersion: revision, accountKey },
    metered: true,
    current,
    async invoke(request) {
      const token = await getToken()
      if (!token || !current()) throw Error('连接已变化')
      return completion('https://api.moonshot.cn/v1/chat/completions', token, model, request, 'Kimi')
    },
  })
  return Object.assign(agent, {
    explicit: true,
    async testConnection() {
      const token = await getToken()
      if (!token || !current()) throw Error('连接已变化')
      const res = await fetch('https://api.moonshot.cn/v1/models', {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(9000),
      })
      const found = res.ok && (await res.json()).data?.some((entry: { id: string }) => entry.id === model)
      return {
        checkedAt: new Date().toISOString(),
        status: found ? 'available' : res.status === 403 || res.status === 401 ? 'unavailable' : 'unknown',
        reason: found ? '模型目录已确认' : '模型目录未确认，请检查密钥和模型权限。',
      }
    },
  })
}
// Only the launch environment may opt a metered Moonshot account into the host.
// The actual transport uses process credentials, so an injected environment must match.
export function enabledAccount(env: NodeJS.ProcessEnv) {
  if (
    env.NEKO_KIMI_ENABLED !== '1' ||
    !kimiReady() ||
    !env.KIMI_MODEL ||
    env.MOONSHOT_API_KEY !== process.env.MOONSHOT_API_KEY ||
    env.KIMI_MODEL !== process.env.KIMI_MODEL
  )
    return
  return {
    providerId: 'moonshot',
    connectionId: 'moonshot-direct',
    configVersion: hash(env.KIMI_MODEL),
    accountKey: hash(`neko-moonshot:${env.MOONSHOT_API_KEY}`).slice(0, 24),
  }
}
export function createAgent(binding: {
  providerId: string
  connectionId: string
  configVersion: string
  accountKey: string
}) {
  const { providerId, ...connection } = binding
  if (providerId === 'moonshot' && kimiReady() && process.env.KIMI_MODEL) {
    const key = process.env.MOONSHOT_API_KEY
    const modelId = process.env.KIMI_MODEL
    return textAgent({
      agentId: 'kimi',
      providerId,
      displayName: 'Kimi',
      modelId,
      connection,
      invoke: runKimi,
      metered: true,
      current: () => key === process.env.MOONSHOT_API_KEY && modelId === process.env.KIMI_MODEL,
    })
  }
}
