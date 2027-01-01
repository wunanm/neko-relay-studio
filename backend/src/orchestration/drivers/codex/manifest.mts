export const entries = [
  {
    id: 'codex',
    supportsSubtasks: true,
    promptDialect: 'assembly' as const,
    triageLowCost: true,
    // The same deadline covers CLI startup, subscription verification and the model reply.
    triageTimeoutMs: 45000,
    async recoverReply(...args: Parameters<typeof import('./receipt.mts').recoverReply>) {
      return (await import('./receipt.mts')).recoverReply(...args)
    },
    receiptLookup: 'codex_thread_read' as const,
    defaultEffort: (_model: string, planning: boolean) => (planning ? 'medium' : 'low'),
    bayesFamily: (model: string, provider: string | undefined, connection: string) =>
      provider === transport.provider && connection === transport.connection
        ? model.replace(/^(gpt-\d+)(?:\.\d+)*(?=-|$)/, '$1.x')
        : undefined,
    async createWorkerAgent({ modelId }: { modelId: string }, effort?: string) {
      const { codexAgent } = await import('./agent.mts')
      return codexAgent({ model: modelId, effort })
    },
    refreshPool: 'codex',
    skill: 'gpt',
    native: 'full',
    planning: true,
    name: '小龙',
    label: 'Codex',
    avatar: 'gpt',
    relay: true,
    price: 'quota',
    effort: 'medium',
    levels: ['low', 'medium', 'high', 'xhigh'],
  },
]
export const transport = { provider: 'openai', connection: 'codex-cli', stream: true }
