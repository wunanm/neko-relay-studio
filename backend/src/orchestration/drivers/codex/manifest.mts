export const entries = [
  {
    id: 'codex',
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
