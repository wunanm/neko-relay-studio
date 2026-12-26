import type { ModelCatalog } from '../types/relay'

export function estimateTokens(s: string): number {
  if (!s) return 0
  return Math.ceil([...s].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 1 : 0.28), 0))
}

export function resolveContextWindow(catalog: ModelCatalog, modelId: string, agentId = modelId): number {
  const gpt = catalog.gptModels.find((m) => m.id === modelId)
  if (gpt?.contextWindow && gpt.contextWindow > 0) return gpt.contextWindow
  const model = agentId
  if (model.startsWith('neko:claude')) return 200_000
  if (model === 'neko' || model === 'neko-acp' || model.startsWith('neko:')) return 512_000
  if (model === 'kimi') return 256_000
  if (model === 'dsh') return 131_072
  if (model === 'acp') return 200_000
  if (/gpt-6\.[12]-(sol|terra)/i.test(modelId)) return 475_000
  return 258_400
}

export function estimateHarnessOverhead(model: string, directApi = false) {
  if (model === 'dsh' && directApi) {
    return {
      systemTokens: 420,
      toolsTokens: 0,
      systemNote: '百炼直连 API 轻量系统角色提示',
      toolsNote: '直连纯对话模式，无本地 CLI 工具开销',
    }
  }
  if (model === 'kimi') {
    return {
      systemTokens: 480,
      toolsTokens: 0,
      systemNote: 'Moonshot Kimi 对话角色系统提示',
      toolsNote: '纯 API 模式，未挂载客户端工具',
    }
  }
  if (model === 'neko' || model === 'neko-acp' || model.startsWith('neko:')) {
    return {
      systemTokens: 3200,
      toolsTokens: 8600,
      systemNote: 'Antigravity (agy) 系统指令与安全边界提示',
      toolsNote: 'Antigravity 内置只读检索与工作区工具声明',
    }
  }
  if (model === 'dsh') {
    return {
      systemTokens: 1800,
      toolsTokens: 3400,
      systemNote: '按客户端系统提示估算，实际开销取决于连接方式',
      toolsNote: '按本地辅助工具估算，直连模式可能更少',
    }
  }
  return {
    systemTokens: 2800,
    toolsTokens: 6400,
    systemNote: '按只读会话系统提示与沙盒约束估算',
    toolsNote: '按运行时基础协议与上下文声明估算',
  }
}
