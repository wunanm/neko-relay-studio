import { createHash } from 'node:crypto'
import type { AgentRun, RuntimeMember } from '../../contracts.mjs'
import { catalog, onboarding, type Registration, registration, resolveDriver } from './catalog.mts'
import { memberRecord } from './memberRegistry.mts'

export { identity } from './catalog.mts'

const digest = (s: unknown) => createHash('sha256').update(JSON.stringify(s)).digest('hex').slice(0, 24)
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Object.assign(Error(message), { status: 409 })
}

// The opaque option key changes if the host switches connections. The browser
// never supplies a model name, executable or account binding for dispatch.
type Adapter = ReturnType<typeof resolveDriver>
type Option = ReturnType<typeof memberOption>
type Route = {
  agent: RuntimeMember
  entry: Registration
  adapter: Adapter
  option: Option
  profile: {
    memberId: string
    agentId: string
    driverId: string
    connectionId: string
    modelId?: string
    reasoningEffort: string | null
    configVersion?: string | number
    accountRef: string | null
    quotaPool: string
  }
}
export type ChannelPerson = { id: string; name: string; options: Option[]; defaultKey?: string }
export type ChannelDirectory = ReturnType<typeof channelDirectory>
export function channelDirectory(agents: RuntimeMember[], entries = catalog) {
  const people = new Map<string, ChannelPerson>(),
    routes = new Map<string, Route>()
  for (const agent of agents) {
    const entry = registration(agent.agentId, entries)
    if (!entry) continue
    const record = memberRecord(agent)
    const id = entry.member ?? agent.agentId
    const person: ChannelPerson = people.get(id) ?? {
      id,
      name: entry.name || agent.displayName || agent.agentId,
      options: [],
    }
    people.set(id, person)
    const driver = entry.label ?? agent.providerId ?? agent.agentId
    const adapter = resolveDriver(agent, entry)
    const { levels } = adapter
    for (const level of levels) {
      const profile = {
        memberId: id,
        agentId: agent.agentId,
        driverId: driver,
        connectionId: agent.connectionId ?? agent.connection?.connectionId ?? agent.agentId,
        modelId: agent.modelId,
        reasoningEffort: level || null,
        configVersion: agent.connection?.configVersion ?? agent.modelId,
        accountRef: agent.connection?.accountKey ? digest(agent.connection.accountKey) : null,
        quotaPool: entry.quota ?? agent.providerId ?? agent.agentId,
      }
      const key = digest(profile)
      if (routes.has(key)) continue
      const option = memberOption({ agent, entry, adapter, level, key, record, driver })
      person.options.push(option)
      routes.set(key, { option, profile, agent, adapter, entry })
    }
  }
  for (const p of people.values()) {
    const levels = ['none', 'low', 'medium', 'high', 'xhigh', 'max']
    p.options.sort(
      (
        a: { driver: string; model: string; effort: string },
        b: { driver: string; model: string; effort: string }
      ) =>
        a.driver.localeCompare(b.driver) ||
        a.model.localeCompare(b.model) ||
        levels.indexOf(a.effort) - levels.indexOf(b.effort)
    )
    const priority = Math.min(...p.options.map((route) => route.priority))
    const pool = p.options.filter((route: { priority: number }) => route.priority === priority)
    p.defaultKey = (
      pool.find(
        (o: { ready: unknown; preferred: unknown; favorite: unknown }) => o.ready && o.preferred && o.favorite
      ) ??
      pool.find((o: { ready: unknown; preferred: unknown }) => o.ready && o.preferred) ??
      pool.find((o: { ready: unknown }) => o.ready) ??
      pool.find((o: { preferred: unknown }) => o.preferred) ??
      pool[0]
    ).key
  }
  return { people: [...people.values()], routes, guides: onboarding(agents, entries) }
}
function memberOption({
  agent,
  entry,
  adapter,
  level,
  key,
  record,
  driver,
}: {
  agent: RuntimeMember
  entry: Registration
  adapter: ReturnType<typeof resolveDriver>
  level: string
  key: string
  record: ReturnType<typeof memberRecord>
  driver: string
}) {
  const { model, modelLabel } = adapter
  const paid =
    record.priced &&
    !record.requiresSpendCap &&
    !agent.acpFiles &&
    !!agent.connection?.accountKey &&
    agent.connection.configVersion != null &&
    !!agent.connection.connectionId &&
    !!agent.providerId &&
    !!agent.modelId &&
    !!agent.current &&
    agent.capabilities?.tags?.includes('text') !== false
  const contextWindow = agent.contextWindow ?? agent.capabilities?.contextWindow
  return {
    ...(agent.capabilities?.acp && { acp: { ...agent.capabilities.acp } }),
    ...(contextWindow !== undefined &&
      Number.isSafeInteger(contextWindow) &&
      contextWindow > 0 && { contextWindow }),
    key,
    ...((agent.prepareDirect || agent.prepareAcp) && { standby: true }),
    ...(entry.experimental && { experimental: true }),
    canRelay: entry.relay === true || agent.acpRelay === true,
    canExplore: entry.relay === true,
    nativeExecution: !!agent.runNative,
    ...(record.acpBinding && { acpBinding: record.acpBinding }),
    ...(record.requiresSpendCap && { requiresSpendCap: true }),
    ...(paid &&
      agent.billingRates && {
        executionPrice: { input: agent.billingRates.input, output: agent.billingRates.output },
      }),
    canExecute:
      record.dispatchable &&
      ((record.canPlan && (!agent.explicit || (!!record.acpBinding && !!agent.runNative))) || paid) &&
      !entry.reviewOnly &&
      !agent.agentId.startsWith('neko:claude-'),
    modelLabel,
    avatar: entry.avatar ?? agent.agentId,
    reviewOnly: entry.reviewOnly,
    textPreset: entry.textPreset,
    imagePreset: entry.imagePreset ?? 'image',
    priority: entry.priority ?? 0,
    favorite: !!entry.preferredModel && model.includes(entry.preferredModel),
    image: agent.capabilities?.inputTypes?.includes('image') === true,
    driver,
    agentId: agent.agentId,
    modelId: agent.modelId,
    model,
    effort: level,
    preferred: level === (entry.preferredEffort ?? adapter.effort),
    ready: record.dispatchable,
    reason: agent.health?.reason,
    remaining: agent.health?.remaining,
    price: agent.priced || agent.metered ? 'metered' : (entry.price ?? 'unknown'),
  }
}
export function bindMember(
  directory: ChannelDirectory,
  member: { key: string; id: string },
  requireReady = true
) {
  const route = directory.routes.get(member.key)
  check(route && route.profile.memberId === member.id, '成员配置已变更，请重新选择型号。')
  if (requireReady) check(route.option.ready, '该成员暂不可用，请核对连接或额度。')
  const { agent, profile, adapter } = route
  return {
    ...agent,
    profile,
    consultation: route.option,
    reasoningEffort: profile.reasoningEffort ?? agent.reasoningEffort,
    run: (request: AgentRun) => adapter.run(request, profile.reasoningEffort),
  }
}
