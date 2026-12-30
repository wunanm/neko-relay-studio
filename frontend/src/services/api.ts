import {
  type GlobalEvent,
  type GlobalEventData,
  ProtocolClient,
  type Transport,
  validGlobalEvent,
} from '../../../packages/protocol/index.mts'
import {
  type BackendHealth,
  DEFAULT_MODEL_CATALOG,
  type DiffReport,
  type ModelCatalog,
  type RelayTask,
  type WorkspaceTreeResponse,
} from '../types/relay'
import { appEvents } from './appEvents'
import { observationStream } from './observation'
import { applyRelayState, clearRelayState } from './relayState'

function resolveApiBase(): string {
  const envBase = import.meta.env.VITE_API_BASE as string | undefined
  if (envBase) return envBase
  if (typeof window !== 'undefined' && /^https?:$/.test(window.location.protocol)) {
    const location = window.location
    return location.origin
  }
  return 'http://localhost:3456'
}

const API_BASE = resolveApiBase()
const SANDBOX_STORAGE_KEY = 'neko_gpt_relay_sandbox_tasks_v2'

async function loadSandboxTasks(): Promise<RelayTask[]> {
  try {
    const raw = localStorage.getItem(SANDBOX_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as RelayTask[]
      if (Array.isArray(parsed) && parsed.length > 0)
        return parsed.map((task) => ({ ...task, legacyArchive: true }))
    }
  } catch {
    // ignore
  }
  return []
}

export const sendJson: Transport = async (path, init, timeoutMs = init.method === 'POST' ? 15000 : 8000) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json' },
      signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
    })
    if (!res.ok) {
      const error: unknown = await res.json().catch(() => null)
      throw Error(
        error && typeof error === 'object' && 'error' in error && typeof error.error === 'string'
          ? error.error
          : `HTTP ${res.status}`
      )
    }
    return res.json()
  } finally {
    clearTimeout(timer)
  }
}
export const rpc = new ProtocolClient(sendJson)
export const relayApi = {
  treeFor: (workspacePath: string) => rpc.call('workspaceTree', { body: { workspacePath } }),
  upload: (id: string, data: string, signal: AbortSignal) =>
    rpc.call('attachment', { params: { id }, body: { data }, signal }),
  async catModels(proxyPort = 0) {
    return (await rpc.call('catModels', { body: { proxyPort } })).models
  },
  limits: (id: string, section?: 'codex' | 'neko' | 'money' | 'history', force = false) =>
    rpc.call('limits', { params: { id }, body: { section, force } }),
  apiBase: API_BASE,
  async checkHealth(): Promise<BackendHealth | null> {
    try {
      return await rpc.call('health', { timeout: 3000 })
    } catch {
      return null
    }
  },
  async getModelCatalog(online: boolean): Promise<ModelCatalog> {
    if (online) {
      try {
        const data = await rpc.call('models')
        return {
          ...DEFAULT_MODEL_CATALOG,
          ...data,
          reasoningEfforts: data.reasoningEfforts?.length
            ? data.reasoningEfforts
            : DEFAULT_MODEL_CATALOG.reasoningEfforts,
          gptModels: data.gptModels?.length ? data.gptModels : DEFAULT_MODEL_CATALOG.gptModels,
          nekoModels: data.nekoModels ?? DEFAULT_MODEL_CATALOG.nekoModels,
        }
      } catch {
        return DEFAULT_MODEL_CATALOG
      }
    }
    return DEFAULT_MODEL_CATALOG
  },

  async listTasks(online: boolean): Promise<RelayTask[]> {
    if (online) {
      const data = await rpc.call('legacy')
      return data.tasks
    }
    return loadSandboxTasks()
  },

  async getDiff(
    online: boolean,
    id: string,
    laneId?: string | null,
    signal?: AbortSignal
  ): Promise<DiffReport> {
    if (online) {
      return rpc.call('diff', {
        params: { id },
        body: { laneId: laneId ?? undefined },
        signal,
        timeout: 12000,
      })
    }
    return {
      isGitRepo: false,
      branch: null,
      summary: { filesChanged: 0, additions: 0, deletions: 0 },
      files: [],
    }
  },

  async readWorkspaceFile(
    online: boolean,
    id: string,
    filePath: string,
    laneId?: string | null
  ): Promise<string> {
    if (online) {
      return (
        await rpc.call('file', { params: { id }, body: { path: filePath, laneId: laneId ?? undefined } })
      ).content
    }
    return `// 离线沙盒模式：连接后端后可读取 ${filePath}`
  },

  async getWorkspaceTree(
    online: boolean,
    id: string,
    laneId?: string | null
  ): Promise<WorkspaceTreeResponse> {
    if (online) {
      return rpc.call('tree', { params: { id }, body: { laneId: laneId ?? undefined } })
    }
    return { root: '', totalEntries: 0, truncated: false, tree: [] }
  },

  async openInLocalSystem(
    online: boolean,
    id: string,
    options: { relPath?: string; laneId?: string | null; mode: 'explorer' | 'terminal' | 'editor' }
  ): Promise<void> {
    if (!online) return
    await rpc.call('open', {
      params: { id },
      body: { relPath: options.relPath || '', laneId: options.laneId || '', mode: options.mode },
    })
  },

  async pickLocalDirectory(online: boolean): Promise<string | null> {
    if (typeof window !== 'undefined' && window.desktopAPI?.pickDirectory) {
      return window.desktopAPI.pickDirectory()
    }
    if (online) {
      return (await rpc.call('pickDirectory', { body: {}, timeout: 120000 })).path
    }
    return null
  },

  subscribeEvents(
    onSnapshot?: (
      id: string,
      status: string,
      updatedAt: string,
      update?: GlobalEventData<'orchestration_snapshot'>['members'] & { planVersion?: number }
    ) => void,
    onReconnect?: () => void,
    onConnection?: (ready: boolean) => void
  ): () => void {
    let connected = false
    return observationStream(
      `${API_BASE}/api/events`,
      (es) => {
        if (onSnapshot) {
          const receive = <Name extends GlobalEvent>(
            name: Name,
            handle: (value: GlobalEventData<Name>) => void
          ) => {
            es.addEventListener(name, (event) => {
              let detail: unknown
              try {
                detail = JSON.parse((event as MessageEvent).data)
              } catch {
                return
              }
              if (validGlobalEvent(name, detail)) handle(detail)
            })
          }
          receive('orchestration_terminal', (detail) => appEvents.terminal.emit(detail))
          receive('relay_state', (detail) => {
            if (es.readyState !== EventSource.CLOSED) applyRelayState(detail)
          })
          receive('orchestration_summary', (detail) => appEvents.summary.emit(detail))
          receive('orchestration_snapshot', (detail) => {
            const { taskId, status, updatedAt, members, planVersion } = detail
            appEvents.snapshot.emit(detail)
            onSnapshot(taskId, status, updatedAt, { ...members, planVersion })
          })
        }
      },
      (ready) => {
        if (!ready) clearRelayState()
        onConnection?.(ready)
        if (ready && connected) {
          appEvents.restored.emit()
          onReconnect?.()
        }
        if (ready) connected = true
      }
    )
  },
}
