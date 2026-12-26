// Beijing public peak rates, micro-CNY/token. Estimates ignore discounts and cache hits.
// https://help.aliyun.com/zh/model-studio/deepseek-v4-1-flash
export const bailianModel = 'deepseek-v4.1-flash-1214'
const updatedAt = '2026-12-16'
export const rates = { input: 2, output: 8, currency: 'CNY', source: `bailian-beijing-${updatedAt}` }
export const referencePrices = {
  [bailianModel]: { ...rates, provider: 'bailian', updatedAt, label: '北京峰时价' },
}
