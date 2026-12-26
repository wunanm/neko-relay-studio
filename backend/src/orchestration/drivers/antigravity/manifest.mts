import { tieredDriver } from '../modelDrivers.mjs'
const cloud = {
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
