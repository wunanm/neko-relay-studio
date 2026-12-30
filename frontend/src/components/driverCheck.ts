type Member = { id: string; enabled: boolean; status: string; reason?: string; model: string }
// Enabling and checking the connection never implies consent to a paid smoke message.
export async function checkDriver(
  member: Member,
  invoke: (body: Record<string, unknown>) => Promise<{ members: Member[] }>
) {
  const { id, model } = member
  async function step(action: 'test' | 'toggle') {
    const { members } = await invoke(action === 'toggle' ? { action, id, enabled: true } : { action, id })
    const item = members.find((m) => m.id === id)
    if (!item?.enabled || item.model !== model) throw Error('成员或型号已变化，请核对当前连接。')
    return item
  }
  if (!member.enabled) await step('toggle')
  return step('test')
}
export function driverCapability(id: string, acp = false) {
  if (id === 'kimi-code') return '仅对话与接力'
  if (id === 'kimi') return '对话与接力 · 按量计费'
  if (id === 'claude' && acp) return '对话 · 支持 ACP'
  return '文本调用'
}
