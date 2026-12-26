export const entries = [
  {
    id: 'claude',
    experimental: true,
    name: '小克',
    label: 'Claude Code',
    relay: true,
    priority: 1,
    price: 'quota',
    program: 'claude',
    guide: '登录 Claude Code，在「Agent 接入中心 → 实验性接入」选择本机程序，填写模型 ID。',
  },
]
export const transport = { provider: 'anthropic', connection: 'claude-cli' }
