// Relay is opt-in. Supporting a single discussion turn grants no further capabilities.
const relayMembers = new Set(['codex', 'neko', 'claude', 'dsh', 'local-text', 'kimi'])
export const supportsRelay = (id) => relayMembers.has(id)

// Advertise only observed capabilities. A configured CLI may still need login.
export function memberRecord({
  agentId,
  displayName,
  providerId,
  modelId,
  connectionId,
  health,
  capabilities,
  metered,
  priced,
  explicit,
}) {
  const status = health?.status
  const driver = agentId.startsWith('api-')
    ? 'desktop'
    : (supportsRelay(agentId) && agentId !== 'neko') || agentId === 'opencode' || agentId.startsWith('neko:')
      ? 'discussion'
      : null
  return {
    agentId,
    displayName,
    providerId,
    modelId,
    explicit,
    connectionId,
    capabilities,
    canPlan: !metered && !priced && capabilities?.tags?.includes('text') !== false,
    chatDriver: driver,
    dispatchable: (!status || status === 'available') && health?.remaining !== 0,
    health: { status, remaining: health?.remaining, checkedAt: health?.checkedAt, reason: health?.reason },
  }
}

export function memberRegistry(entries) {
  return [...new Map(entries.map((a) => [a.agentId, memberRecord(a)])).values()]
}
