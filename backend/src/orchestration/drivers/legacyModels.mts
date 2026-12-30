import type { RuntimeMember } from '../../contracts.mjs'
// Keep historical model ids and project rules stable across upgrades.
export const defaultWorker = 'dsh'
export function legacyWorker(model: string) {
  return ['acp', 'kimi', 'neko', defaultWorker].includes(model) || /^neko:[a-zA-Z0-9._-]{2,80}$/.test(model)
}
export function legacySchedule(id: string) {
  const manual = id === 'kimi' || id === 'acp'
  const group = id.startsWith('neko:gemini')
    ? 'Gemini Models'
    : /^neko:(claude|gpt)/.test(id)
      ? 'Claude and GPT models'
      : ''
  return { manual, group, fish: id === defaultWorker, cat: id.startsWith('neko') }
}
export function streamFormat(provider: string) {
  return provider === 'codex'
    ? 'responses'
    : provider === 'neko'
      ? 'messages'
      : provider === 'dsh'
        ? 'delta'
        : undefined
}
export const consultationAgent = (model: string) => (/^(gpt-|o[1-9])/.test(model) ? 'codex' : model)
export function skillFamily(model: string) {
  return model === 'neko' || model.startsWith('neko:')
    ? family(model)
    : model === 'neko-acp'
      ? 'neko'
      : ['dsh', 'kimi', 'acp'].includes(model)
        ? model
        : 'gpt'
}
export function personalRulePath(model: string) {
  const name = family(model)
  if (name === 'gpt' && !/^gpt-/i.test(model)) return
  return personalNames[name]
}

export function workerEnvironment(agentId?: string) {
  const access =
    agentId === 'codex'
      ? ['CODEX_HOME', 'OPENAI_API_KEY']
      : agentId === 'dsh'
        ? ['DSH_HOME', 'BAILIAN_API_KEY']
        : agentId
          ? ['AGY_CONFIG_DIR', 'NEKO_AGY_ACCOUNT_KEY']
          : []
  return access
}
// Preserve existing library identifiers. A custom endpoint cannot claim a built-in model's grants.
export const modelKey = (a: RuntimeMember) =>
  a.explicit || a.providerId === 'antigravity' || ['dsh', 'kimi'].includes(a.agentId) ? a.agentId : a.modelId
export const supportsImages = (model: string, direct = false) =>
  model === 'dsh'
    ? direct
    : model === 'kimi'
      ? /k2\.[5-9]|vision|vl/i.test(process.env.KIMI_MODEL || '')
      : !['acp', 'neko-acp'].includes(model)

export const targets = ['neko', 'claude', 'gpt', 'dsh', 'kimi', 'acp']
export function family(model: string) {
  if (model.startsWith('neko:claude')) return 'claude'
  if (model.startsWith('neko')) return 'neko'
  return ['dsh', 'kimi', 'acp'].includes(model) ? model : 'gpt'
}

const personalNames: Record<string, string[]> = {
  gpt: ['.codex', 'AGENTS.md'],
  neko: ['.gemini', 'config', 'GEMINI.md'],
  claude: ['.claude', 'CLAUDE.md'],
  dsh: ['.dsh', 'AGENTS.md'],
  kimi: ['.kimi', 'AGENTS.md'],
}
