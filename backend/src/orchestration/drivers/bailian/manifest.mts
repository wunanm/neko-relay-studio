import { FISH_REASONING_EFFORTS } from './effort.mjs'
import { referencePrices } from './pricing.mjs'
export const entries = [
  {
    id: 'dsh',
    skill: 'self',
    native: 'direct',
    supportsMcp: true,
    name: '大肥鱼',
    label: '百炼',
    referencePrices,
    relay: true,
    effort: 'high',
    levels: FISH_REASONING_EFFORTS,
  },
]
