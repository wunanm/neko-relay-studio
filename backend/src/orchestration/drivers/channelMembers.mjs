import { createHash } from 'node:crypto'
import { memberRecord, supportsRelay } from './memberRegistry.mjs'
import { FISH_REASONING_EFFORTS } from '../../store.mjs'

export function identity(id) {
  if (id.startsWith('neko:gemini-')) return 'neko'
  if (id.startsWith('neko:claude-') || id === 'claude') return 'claude'
  return id
}
const names = new Map([
  ['neko', '猫猫'],
  ['claude', '小克'],
  ['dsh', '大肥鱼'],
  ['codex', '小龙'],
])
const digest = (s) => createHash('sha256').update(JSON.stringify(s)).digest('hex').slice(0, 24)
const check = (ok, message) => {
  if (!ok) throw Object.assign(Error(message), { status: 409 })
}

// The opaque option key changes if the host switches connections. The browser
// never supplies a model name, executable or account binding for dispatch.
export function channelDirectory(agents) {
  const people = new Map(),
    routes = new Map()
  for (const a of agents) {
    const record = memberRecord(a)
    if (!record.chatDriver) continue
    const id = identity(a.agentId),
      person = people.get(id) ?? { id, name: names.get(id) || a.displayName || a.agentId, options: [] }
    people.set(id, person)
    const agy = a.agentId.startsWith('neko:'),
      driver = agy
        ? 'Antigravity'
        : a.agentId === 'claude'
          ? 'Claude Code'
          : a.agentId === 'codex'
            ? 'Codex'
            : a.agentId === 'dsh'
              ? '百炼'
              : a.providerId || a.agentId
    const effort = agy ? a.modelId.match(/-(low|medium|high|xhigh)$/)?.[1] : undefined
    const def = effort ?? a.reasoningEffort ?? (id === 'codex' ? 'medium' : id === 'dsh' ? 'high' : '')
    const levels =
      id === 'dsh'
        ? FISH_REASONING_EFFORTS
        : id === 'codex'
          ? [...new Set([def, 'low', 'medium', 'high', 'xhigh'])]
          : [def]
    for (const level of levels) {
      const profile = {
        memberId: id,
        agentId: a.agentId,
        driverId: driver,
        connectionId: a.connectionId ?? a.connection?.connectionId ?? a.agentId,
        modelId: a.modelId,
        reasoningEffort: level || null,
        configVersion: a.connection?.configVersion ?? a.modelId,
        accountRef: a.connection?.accountKey ? digest(a.connection.accountKey) : null,
        quotaPool: agy ? (id === 'claude' ? 'claude-gpt' : 'gemini') : (a.providerId ?? a.agentId),
      }
      const key = digest(profile)
      if (routes.has(key)) continue
      const option = {
        key,
        canRelay: supportsRelay(id),
        image: a.capabilities?.inputTypes?.includes('image') === true,
        driver,
        agentId: a.agentId,
        modelId: a.modelId,
        model: effort ? a.modelId.slice(0, -effort.length - 1) : a.modelId,
        effort: level,
        preferred: def === level && (!agy || level === 'medium'),
        ready: record.dispatchable,
        reason: a.health?.reason,
        remaining: a.health?.remaining,
        price:
          a.priced || a.metered ? 'metered' : agy || id === 'codex' || id === 'claude' ? 'quota' : 'unknown',
      }
      person.options.push(option)
      routes.set(key, { option, profile, agent: a })
    }
  }
  for (const p of people.values()) {
    const levels = ['none', 'low', 'medium', 'high', 'xhigh', 'max']
    p.options.sort(
      (a, b) =>
        a.driver.localeCompare(b.driver) ||
        a.model.localeCompare(b.model) ||
        levels.indexOf(a.effort) - levels.indexOf(b.effort)
    )
    // Claude Code always requires an explicit choice when Antigravity is present.
    const primary = p.options.filter((o) => p.id !== 'claude' || o.driver === 'Antigravity')
    const pool = primary.length ? primary : p.options
    p.defaultKey = (
      pool.find((o) => o.ready && o.preferred && o.model.includes('sonnet')) ??
      pool.find((o) => o.ready && o.preferred) ??
      pool.find((o) => o.ready) ??
      pool.find((o) => o.preferred) ??
      pool[0]
    ).key
  }
  return { people: [...people.values()], routes }
}
export function bindMember(directory, member, requireReady = true) {
  const route = directory.routes.get(member.key)
  check(route && route.profile.memberId === member.id, '成员配置已变更，请重新选择型号。')
  if (requireReady) check(route.option.ready, '该成员暂不可用，请核对连接或额度。')
  const { agent, profile } = route
  return {
    ...agent,
    profile,
    reasoningEffort: profile.reasoningEffort ?? agent.reasoningEffort,
    run: (request) => agent.run({ ...request, reasoningEffort: profile.reasoningEffort ?? undefined }),
  }
}
