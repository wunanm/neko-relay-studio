import { FISH_REASONING_EFFORTS } from './effort.mts'
import { referencePrices } from './pricing.mts'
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
