export const profiles: Record<string, [string, string, string]> = {
  compatible: ['', '', ''],
  local: ['本机模型', 'http://127.0.0.1:11434/v1', ''],
  moonshot: ['Kimi', 'https://api.moonshot.cn/v1', ''],
  bailian: ['百炼', 'https://dashscope.aliyuncs.com/compatible-mode/v1', ''],
}
export const labels: Record<string, string> = {
  available: '已连接',
  unavailable: '不可用',
  configured: '已配置',
  unknown: '待验证',
  checking: '检查中',
}
export const levels: Record<string, string> = { low: '低', medium: '中', high: '高', xhigh: '超高' }
