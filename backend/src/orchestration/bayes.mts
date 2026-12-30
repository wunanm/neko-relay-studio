import { createHash } from 'node:crypto'
import type { Dimensions, LearningAgent } from './experience.mts'

// A symmetric Beta(3,3) prior keeps the first few work items close to neutral.
export const firstPassPrior = (successes: number, attempts: number) => (successes + 3) / (attempts + 6)

export const fileTypes = (files: string[]) => [
  ...new Set(
    (files ?? [])
      .map((file) => file.match(/\.([a-z0-9]{1,10})$/i)?.[1]?.toLowerCase())
      .filter((x) => x !== undefined)
  ),
]

export const blendHistory = (prior: number, probability: number) => prior * 0.7 + probability * 0.3

import { registration } from './drivers/catalog.mts'

// Never join a user-defined endpoint by merely recognising a public model name.
// Preserve opaque revisions. Only a known, model-derived setting can be collapsed.
export function bayesianCohort(group: Dimensions, agent: LearningAgent) {
  const connectionId = agent.connection?.connectionId ?? agent.profile?.connectionId ?? group.agentId
  const account = agent.connection?.accountKey ?? agent.profile?.accountRef
  const local = group.origin === 'simulation' || group.providerId === 'local'
  const entry = registration(group.agentId)
  const family =
    account || local
      ? entry?.bayesFamily?.(group.modelId, group.providerId, connectionId, group.agentId)
      : undefined
  const { agentId, modelId, modelVersion, configVersion } = group
  const modelConfig =
    configVersion === modelId ||
    (typeof configVersion === 'string' &&
      configVersion.startsWith(`${modelId}/`) &&
      /^(?:none|low|medium|high|xhigh|max)$/.test(configVersion.slice(modelId.length + 1)))
  const key = [
    'role-bayes-1',
    group.origin,
    group.providerId,
    connectionId,
    account ?? (local ? 'offline' : null),
    group.memberId,
    group.driverId,
    family && entry?.familyAgent ? entry.familyAgent(family) : agentId,
    family ?? modelId,
    family && typeof modelVersion === 'string'
      ? modelVersion.replace(/^(v?\d+)(?:\.\d+)+$/, '$1.x')
      : modelVersion,
    family && modelConfig ? family : configVersion,
    family ? null : group.reasoningEffort,
    group.role,
    group.duty,
    group.difficulty,
    group.taskType,
    group.preset,
  ]
  return createHash('sha256').update(JSON.stringify(key)).digest('hex')
}

export function bayesianDetails(rows: { group: Dimensions }[]) {
  const versions = new Set(
    rows.map(({ group }: { group: { modelId: string; modelVersion: unknown } }) =>
      JSON.stringify([group.modelId, group.modelVersion])
    )
  )
  return { versions: versions.size }
}
