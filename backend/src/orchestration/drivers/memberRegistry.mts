import type { RuntimeMember } from '../../contracts.mjs'
import { registration } from './catalog.mts'
import { acpBinding } from './shared/acpBinding.mts'
import { validRates } from './shared/billingRates.mts'
// An ACP binding can use a metered account without a locally verifiable
// price. A CLI login or a chat grant is not a project spending cap.
export function requiresSpendCap(agent: Pick<RuntimeMember, 'acpFiles' | 'metered' | 'priced'>) {
  return !!(agent.acpFiles && agent.metered && !agent.priced)
}
// Advertise only observed capabilities. A configured CLI may still need login.
export function memberRecord(agent: RuntimeMember) {
  const {
    agentId,
    displayName,
    providerId,
    modelId,
    connectionId,
    health,
    capabilities,
    acpFiles,
    metered,
    priced,
    billingRates,
    explicit,
  } = agent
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
    ...(acpFiles && { acpBinding: acpBinding(agent) }),
    ...(requiresSpendCap({ acpFiles, metered, priced }) && { requiresSpendCap: true }),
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
