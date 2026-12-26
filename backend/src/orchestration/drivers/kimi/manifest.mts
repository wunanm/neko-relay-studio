export const entries = [
  {
    id: 'kimi',
    experimental: true,
    skill: 'self',
    label: 'Kimi',
    relay: true,
    requires: ['MOONSHOT_API_KEY', 'KIMI_MODEL', 'NEKO_KIMI_ENABLED'],
    guide: '在「Agent 接入中心 → 实验性接入」填写 Moonshot API 密钥和模型 ID。按量计费，请勿在群中发送密钥。',
  },
  { id: 'kimi-code', label: 'Kimi Code', avatar: 'kimi', experimental: true, price: 'metered' },
]
