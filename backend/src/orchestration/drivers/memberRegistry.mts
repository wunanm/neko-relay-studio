import type { RuntimeMember } from '../../contracts.mjs'
import { registration } from './catalog.mts'
import { validRates } from './shared/billingRates.mts'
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
  billingRates,
  explicit,
}: RuntimeMember) {
  const status = health?.status
  const entry = registration(agentId)
  const driver = entry ? (entry.chatDriver ?? 'discussion') : null
  return {
    agentId,
    displayName,
    providerId,
    modelId,
    explicit,
    connectionId,
    capabilities,
    metered: !!(metered || priced),
    priced: !!priced && validRates(billingRates),
    canPlan: !metered && !priced && capabilities?.tags?.includes('text') !== false,
    chatDriver: driver,
    dispatchable: (!status || status === 'available') && health?.remaining !== 0,
    health: { status, remaining: health?.remaining, checkedAt: health?.checkedAt, reason: health?.reason },
  }
}

export function memberRegistry(entries: RuntimeMember[]) {
  return [
    ...new Map<string, ReturnType<typeof memberRecord>>(
      entries.map((a) => [a.agentId, memberRecord(a)])
    ).values(),
  ]
}
