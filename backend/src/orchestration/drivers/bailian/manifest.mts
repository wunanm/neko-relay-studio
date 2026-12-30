import { FISH_REASONING_EFFORTS } from './effort.mts'
import { referencePrices } from './pricing.mts'
export const entries = [
  {
    id: 'dsh',
    promptDialect: 'tools' as const,
    async createWorkerAgent(
      { agentId }: { agentId: string },
      _effort: string | undefined,
      tools: import('../shared/text.mts').NativeTurn
    ) {
      const { bailianResources } = await import('./account.mts')
      const resources = await bailianResources(process.env)
      if (!resources?.direct.builtin || resources.accounts.length !== 1) return
      const { createAgent } = await import('./agent.mts')
      const [account] = resources.accounts
      if (!account?.accountKey) return
      const member = createAgent(account, resources.direct, tools)
      if (member?.agentId === agentId) return { ...member, invoke: resources.direct.invoke }
    },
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
