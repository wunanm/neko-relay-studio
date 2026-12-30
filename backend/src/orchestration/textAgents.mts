import { createAgent as bailian } from './drivers/bailian/agent.mts'
import { enabledAccount, createAgent as kimi } from './drivers/kimi/agent.mts'
import { localAgent } from './drivers/local/agent.mts'
import { toolTurn } from './toolExchange.mts'

const factories = {
  moonshot: kimi,
  bailian: (connection: Parameters<typeof bailian>[0], direct: Parameters<typeof bailian>[1]) =>
    bailian(connection, direct, toolTurn),
}
export function textAgents(env: NodeJS.ProcessEnv, bindings: object[] = [], resource?: object) {
  const accounts = bindings as Partial<Parameters<typeof kimi>[0]>[]
  const direct = resource as Parameters<typeof bailian>[1]
  const agents: (ReturnType<typeof import('./drivers/shared/text.mts').textAgent> & {
    endpoint?: string
    priced?: boolean
  })[] = []
  const local = localAgent(env)
  if (local) agents.push(local)
  if (!accounts.some((account) => account.providerId === 'moonshot')) {
    const binding = enabledAccount(env)
    const agent = binding && kimi(binding)
    if (agent) agents.push(Object.assign(agent, { explicit: true }))
  }
  // Cloud accounts come from the host's resource service, never the request body.
  for (const { providerId, connectionId, configVersion, accountKey } of accounts) {
    if (!providerId || !connectionId || configVersion == null || !accountKey) continue
    // Legacy adapters read one process credential per provider. Never guess
    // which account owns it when multiple bindings are configured.
    if (accounts.filter((a) => a.providerId === providerId).length !== 1) continue
    if (!Object.hasOwn(factories, providerId)) continue
    const connection = { providerId, connectionId, accountKey, configVersion }
    const agent = factories[providerId as keyof typeof factories](connection, direct)
    if (agent) agents.push(agent)
  }
  return agents
}
