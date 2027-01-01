import type { JobRecord, RecordedCall, RuntimeMember } from '../../contracts.mjs'
import { transport as agyTransport, entries as antigravity } from './antigravity/manifest.mts'
import { entries as bailian } from './bailian/manifest.mts'
import { entries as claude, transport as claudeTransport } from './claude/manifest.mts'
import { entries as codex, transport as codexTransport } from './codex/manifest.mts'
import { entries as kimi } from './kimi/manifest.mts'
import { entries as local } from './local/manifest.mts'
import { standardDriver } from './modelDrivers.mts'
import { entries as opencode } from './opencode/manifest.mts'

// Host-owned declarations only. Every entry requires an actual agent binding.
// Relay, image support and pricing are independent of display identity.
export interface Registration {
  nativeProvider?: string
  skill?: string
  native?: string
  planning?: boolean
  experimental?: boolean
  supportsMcp?: boolean
  supportsSubtasks?: boolean
  promptDialect?: 'assembly' | 'markup' | 'tools'
  triageLowCost?: boolean
  triageTimeoutMs?: number
  defaultEffort?: (model: string, planning: boolean) => string | undefined
  bayesFamily?: (
    model: string,
    provider: string | undefined,
    connection: string,
    agent: string
  ) => string | undefined
  familyAgent?: (family: string) => string
  sharedHealth?: readonly string[]
  receiptLookup?: 'codex_thread_read'
  recoverReply?: typeof import('./codex/receipt.mts').recoverReply
  createWorkerAgent?: (
    call: { agentId: string; modelId: string },
    effort: string | undefined,
    tools: import('./shared/text.mts').NativeTurn
  ) => Promise<import('../turnWorker.mts').TurnAgent | undefined>
  id?: string
  prefix?: string
  member?: string
  name?: string
  avatar?: string
  chatDriver?: string
  label?: string
  driver?: typeof standardDriver
  price?: string
  quotaProvider?: string
  referencePrices?: Record<
    string,
    { provider: string; input: number; output: number; currency: string; updatedAt: string; label: string }
  >
  quota?: string
  effort?: string
  levels?: readonly string[]
  preferredEffort?: string
  preferredModel?: string
  priority?: number
  relay?: boolean
  reviewOnly?: boolean
  separateTierConnections?: boolean
  refreshPool?: string
  textPreset?: string
  imagePreset?: string
  modelAliases?: Record<string, string>
  guide?: string
  program?: string
  requires?: string[]
}

export const catalog: Registration[] = [
  ...antigravity.map((entry) => ({ ...entry, quotaProvider: agyTransport.provider })),
  ...claude.map((entry) => ({ ...entry, quotaProvider: claudeTransport.provider })),
  ...codex.map((entry) => ({ ...entry, quotaProvider: codexTransport.provider })),
  ...bailian,
  ...local,
  ...kimi,
  ...opencode,
  { prefix: 'api-', chatDriver: 'desktop' },
]

export function triageTimeoutMs(agentId: string) {
  return registration(agentId)?.triageTimeoutMs ?? 8000
}

export function registration(agentId: string, entries = catalog) {
  return entries.find((entry) => entry.id === agentId || (entry.prefix && agentId.startsWith(entry.prefix)))
}

// Display only. Neither these reference prices nor the resulting estimate participate
// in billing, reservations, dispatch identity or retroactive ledger adjustments.
export function describeReceipt({ provider, ...receipt }: { provider: string; [key: string]: unknown }) {
  if (receipt.billed != null || receipt.phase !== 'usage_recorded') return receipt
  if (typeof receipt.agentId !== 'string') return receipt
  const entry = registration(receipt.agentId)
  if (entry?.price === 'quota' && entry.quotaProvider === provider) return { ...receipt, quota: true }
  if (typeof receipt.model !== 'string') return receipt
  const rate = entry?.referencePrices?.[receipt.model]
  if (!rate || rate.provider !== provider || rate.currency !== 'CNY') return receipt
  const { input, output } = receipt
  if (typeof input !== 'number' || typeof output !== 'number') return receipt
  if (![input, output].every((count) => Number.isSafeInteger(count) && count >= 0)) return receipt
  const micros = input * rate.input + output * rate.output
  if (!Number.isSafeInteger(micros) || micros < 0) return receipt
  const { currency, updatedAt, label } = rate
  return {
    ...receipt,
    reference: { micros, currency, updatedAt, label, input: rate.input, output: rate.output },
  }
}
export function identity(agentId: string) {
  return registration(agentId)?.member ?? agentId
}
export function resolveDriver(agent: RuntimeMember, entry: Registration) {
  const driver = entry.driver ?? standardDriver
  return driver(agent, entry)
}
export function refreshesPool(member: string, pool: string) {
  return catalog.some((entry) => (entry.member ?? entry.id) === member && entry.refreshPool === pool)
}
export function onboarding(agents: RuntimeMember[], entries = catalog) {
  return entries
    .filter((entry) => entry.guide && !agents.some((agent) => registration(agent.agentId, entries) === entry))
    .map((entry) => ({
      id: entry.id,
      name: entry.label ?? entry.id,
      guide: entry.guide,
      ...(entry.experimental && { experimental: true }),
      member: entry.member ?? entry.id,
    }))
}

export function nativeExecution(
  agent: RuntimeMember,
  task: JobRecord,
  call: RecordedCall,
  resources?: import('../../contracts.mjs').BillingResources
) {
  const entry = registration(agent.agentId)
  if (
    entry?.planning &&
    ['planner', 'plan_repair'].includes(call.kind) &&
    task.orchestration.planning?.native
  )
    return true
  if (call.effectivePermissions.exec !== 'native') return false
  return (
    (entry?.native === 'full' && (!entry.nativeProvider || entry.nativeProvider === agent.providerId)) ||
    (entry?.native === 'direct' &&
      resources?.direct &&
      'builtin' in resources.direct &&
      resources.direct.builtin &&
      !task.orchestration.planning?.mcp)
  )
}
export function skillTarget(agent: RuntimeMember) {
  if (agent.providerId === 'acp') return 'acp'
  const skill = registration(agent.agentId)?.skill
  return skill === 'self' ? agent.agentId : skill
}

export async function createWorkerAgent(
  tools: import('./shared/text.mts').NativeTurn,
  call: { agentId: string; modelId: string },
  effort?: string
) {
  return registration(call.agentId)?.createWorkerAgent?.(call, effort, tools)
}
export function lowCostModel(agent: RuntimeMember) {
  return (
    agent.reasoningEffort === 'low' ||
    agent.effort === 'low' ||
    (!agent.reasoningEffort && registration(agent.agentId)?.triageLowCost === true) ||
    /(?:^|[-_.:/])(?:flash|haiku|low|hydrogen)(?:$|[-_.:/])/i.test(agent.modelId ?? '')
  )
}
export function modelFamily(agent: RuntimeMember) {
  const model = agent.modelId?.toLowerCase()
  if (!model) return
  if (/(?:^|[/:])(?:gpt|o[1-9]|codex)/.test(model)) return 'gpt'
  return model.match(/(?:^|[/:])(claude|gemini|deepseek|kimi|qwen|llama|mistral|grok)/)?.[1]
}
export const uncertainHealth = new Set(['CODEX_NOT_READY', 'NEKO_QUOTA_UNKNOWN', 'RESOURCE_CHECK_FAILED'])
export const driverFailures = [
  ...catalog.flatMap((entry) => entry.sharedHealth ?? []),
  'NEKO_MODEL_UNAVAILABLE',
  'CHATGPT_LOGIN_REQUIRED',
  'CODEX_NOT_READY',
]
