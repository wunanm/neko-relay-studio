import type { Dimensions, LearningAgent } from './experience.mts'
import { createHash } from 'node:crypto'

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

function nativeFamily(group: Dimensions, connectionId: string) {
  const { agentId, modelId, providerId } = group
  if (providerId === 'openai' && agentId === 'codex' && connectionId === 'codex-cli')
    return modelId.replace(/^(gpt-\d+)(?:\.\d+)*(?=-|$)/, '$1.x')
  if (providerId === 'anthropic' && agentId === 'claude' && connectionId === 'claude-cli')
    return modelId.replace(/^(claude-(?:sonnet|opus|haiku)-\d+)(?:[.-]\d{1,2})?(?=-|$)/, '$1.x')
  if (providerId === 'antigravity' && agentId === `neko:${modelId}` && connectionId === 'agy')
    return modelId
      .replace(/^(gemini-\d+)(?:\.\d+)*(?=-|$)/, '$1.x')
      .replace(/-(?:low|medium|high|xhigh)$/, '')
  if (providerId === 'moonshot' && agentId === 'kimi' && connectionId === 'moonshot-direct')
    return modelId.replace(/^(kimi-k\d+)(?:\.\d+)*(?=-|$)/i, '$1.x')
}

// Never join a user-defined endpoint by merely recognising a public model name.
// Preserve opaque revisions. Only a known, model-derived setting can be collapsed.
export function bayesianCohort(group: Dimensions, agent: LearningAgent) {
  const connectionId = agent.connection?.connectionId ?? agent.profile?.connectionId ?? group.agentId
  const account = agent.connection?.accountKey ?? agent.profile?.accountRef
  const local = group.origin === 'simulation' || group.providerId === 'local'
  const family = account || local ? nativeFamily(group, connectionId) : undefined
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
    family && agentId === `neko:${modelId}` ? `neko:${family}` : agentId,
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
