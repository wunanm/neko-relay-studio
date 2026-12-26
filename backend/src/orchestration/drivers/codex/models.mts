export const REASONING_EFFORTS = Object.freeze([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
])
export const DEFAULT_GPT_MODEL_CATALOG = Object.freeze([
  {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3-Astra',
    tagline: '王牌旗舰龙娘 · 最强推理与复杂后端',
    defaultEffort: 'high',
  },
  {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2-Sol',
    tagline: '极速主力龙娘 · 日常编码与高频联调',
    defaultEffort: 'medium',
  },
  {
    id: 'gpt-6.2-astra',
    label: 'GPT-6.2-Astra',
    tagline: '深思工程龙娘 · 大型模块与严谨收尾',
    defaultEffort: 'high',
  },
  {
    id: 'gpt-reserve',
    label: 'GPT-Reserve',
    tagline: '轻巧省流龙娘 · 快速脚本与轻量接口',
    defaultEffort: 'medium',
  },
  {
    id: 'gpt-6.1-terra',
    label: 'GPT-6.1-Terra',
    tagline: '视觉全能龙娘 · 多模态与综合任务',
    defaultEffort: 'medium',
  },
  {
    id: 'gpt-6.1-sol',
    label: 'GPT-6.1-Sol',
    tagline: '稳健均衡龙娘 · 经典逻辑与收尾测试',
    defaultEffort: 'medium',
  },
])
