export const NEKO_MODELS = Object.freeze(['carbon', 'neon', 'hydrogen', 'helium'])
export const NEKO_MODEL_CATALOG = Object.freeze([
  {
    id: 'carbon',
    label: '碳猫猫 · Carbon',
    fullName: 'Gemini 4 Carbon',
    rpcModel: 'Gemini 4 Carbon',
    tagline: '重炮推理大猫 · 深度架构与复杂前端',
  },
  {
    id: 'neon',
    label: '氖猫猫 · Neon',
    fullName: 'Gemini 4 Neon',
    rpcModel: 'Gemini 4 Neon',
    tagline: '星辰编排猫娘 · 旗舰全能与灵动审美',
  },
  {
    id: 'hydrogen',
    label: '氢猫猫 · Hydrogen',
    fullName: 'Gemini 4 Hydrogen',
    rpcModel: 'Gemini 4 Hydrogen',
    tagline: '光速敲码小猫 · 极速响应与轻量页面',
  },
  {
    id: 'helium',
    label: '氦猫猫 · Helium',
    fullName: 'Gemini Helium',
    rpcModel: 'Gemini Helium',
    tagline: '哈基米 · Antigravity',
  },
])

export const catTiers = { medium: '中', low: '低', high: '高', xhigh: '超高' }
export const catVariants = Object.entries(catTiers).flatMap(([tier, title]) =>
  NEKO_MODEL_CATALOG.filter((m) => tier !== 'xhigh' || m.id !== 'carbon').map((m) => ({
    modelId: `${(m.id === 'helium' ? 'gemini-' : 'gemini-4-') + m.id}-${tier}`,
    displayName: m.label.split(' · ')[0] + (tier === 'medium' ? '' : ` · ${title}`),
  }))
)
export const catSeat = (id: string) =>
  catVariants.some((m) => `neko:${m.modelId}` === id) ? id.slice(0, id.lastIndexOf('-')) : id
