import { tieredDriver } from '../modelDrivers.mts'

const nativeDefaults = {
  promptDialect: 'markup' as const,
  defaultEffort: (model: string) => model.split('-').at(-1),
  bayesFamily: (model: string, provider: string | undefined, connection: string, agent: string) =>
    provider === transport.provider && connection === transport.connection && agent === `neko:${model}`
      ? model.replace(/^(gemini-\d+)(?:\.\d+)*(?=-|$)/, '$1.x').replace(/-(?:low|medium|high|xhigh)$/, '')
      : undefined,
  familyAgent: (family: string) => `neko:${family}`,
  async createWorkerAgent({ agentId }: { agentId: string }) {
    const { createCatTeam } = await import('./agent.mts')
    return createCatTeam().members.find((a) => a.agentId === agentId)
  },
}
const cloud = {
  ...nativeDefaults,
  driver: tieredDriver,
  label: 'Antigravity',
  relay: true,
  price: 'quota',
  preferredEffort: 'medium',
  separateTierConnections: true,
  refreshPool: 'cats',
  textPreset: 'neko-consult-v1',
  imagePreset: 'neko-vision-v1',
}
export const entries = [
  {
    ...cloud,
    prefix: 'neko:gemini-',
    sharedHealth: [
      'NEKO_QUOTA_EXHAUSTED',
      'NEKO_WEEKLY_LIMIT',
      'NEKO_HOURLY_LIMIT',
      'NEKO_QUOTA_UNKNOWN',
      'NEKO_LOGIN_REQUIRED',
      'NEKO_MISSING',
    ],
    skill: 'self',
    native: 'full',
    nativeProvider: 'antigravity',
    member: 'neko',
    name: '猫猫',
    quota: 'gemini',
    modelAliases: {
      'gemini-4-carbon': '碳猫猫',
      'gemini-4-neon': '氖猫猫',
      'gemini-4-hydrogen': '氢猫猫',
      'gemini-helium': '氦猫猫',
    },
  },
  {
    ...cloud,
    prefix: 'neko:claude-',
    skill: 'self',
    native: 'full',
    nativeProvider: 'antigravity',
    member: 'claude',
    name: '小克',
    quota: 'claude-gpt',
    avatar: 'claude',
    preferredModel: 'sonnet',
    reviewOnly: true,
  },
  {
    ...nativeDefaults,
    prefix: 'neko:',
    skill: 'self',
    native: 'full',
    nativeProvider: 'antigravity',
    driver: tieredDriver,
    label: 'Antigravity',
    quota: 'gemini',
    price: 'quota',
  },
]
export const transport = { provider: 'antigravity', connection: 'agy', interrupt: 'AGY_INTERRUPTED' }
