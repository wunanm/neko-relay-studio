import { reasons, type Agent } from '../../services/core'
export const isCat = (a: Agent) => a.agentId.startsWith('neko:gemini-')
export const needsProbe = (a: Agent) => isCat(a) || a.agentId === 'claude' || a.agentId === 'opencode'
export const available = (a: Agent) =>
  a.dispatchable !== false && (!a.health?.status || a.health.status === 'available')
export const catNote = (a: Agent) =>
  a.health?.status === 'checking' ? '正在检查 Gemini 额度…' : (reasons[a.health?.reason ?? ''] ?? '暂不可用')
