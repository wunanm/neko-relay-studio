import { validateRequest, validGlobalEvent } from '../../../packages/protocol/index.mts'
import { applyRelayState, clearRelayState } from './relayState'
import { observationStream } from './observation'
import {
  type BackendHealth,
  DEFAULT_MODEL_CATALOG,
  type DiffReport,
  type ModelCatalog,
  type RelayTask,
  type WorkspaceTreeResponse,
} from '../types/relay'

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

export async function fetchJson<T>(
  path: string,
  init?: RequestInit,
  timeoutMs = init?.method === 'POST' ? 15000 : 8000
): Promise<T> {
  if (init?.method === 'POST' && typeof init.body === 'string')
    validateRequest('POST', path, JSON.parse(init.body))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers || {}),
      },
      signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
    })
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}))
      throw new Error((errBody as { error?: string }).error || `HTTP ${res.status}`)
    }
    return (await res.json()) as T
  } finally {
    clearTimeout(timer)
  }
}

export const relayApi = {
  treeFor(workspacePath: string) {
    return fetchJson<WorkspaceTreeResponse>('/api/workspace/tree', {
      method: 'POST',
      body: JSON.stringify({ workspacePath }),
    })
  },
  upload(id: string, data: string, signal: AbortSignal) {
    return fetchJson<{ id: string }>(`/api/tasks/${encodeURIComponent(id)}/attachments`, {
      method: 'POST',
      body: JSON.stringify({ data }),
      signal,
    })
  },
  async catModels(proxyPort = 0) {
    return (
      await fetchJson<{ models: { id: string; label: string }[] }>('/api/cat-models', {
        method: 'POST',
        body: JSON.stringify({ proxyPort }),
      })
    ).models
  },
  limits(id: string, section?: 'codex' | 'neko' | 'money' | 'history', force = false) {
    return fetchJson<{
      taskId?: string
      retroUsage?: { model: string; usage?: { input: number; output: number } }[]
      performance?: Array<{
        model: string
        role: string
        level: string
        attempts: number
        successes: number
        reworks: number
        tokens: number
        metered: number
        score: number
      }>
      source?: string
      planType?: string
      resetCredits?: number
      neko?: string
      nekoSource?: string
      nekoAt?: string
      money?: {
        error?: string
        at?: number
        coupons?: number | null
        bill?: {
          date: string
          posted: boolean
          pretax: number
          cash: number
          offset: number
        } | null
      }
      windows?: { used: number; minutes: number; reset: number }[]
      at?: string
    }>(`/api/tasks/${encodeURIComponent(id)}/limits`, {
      method: 'POST',
      body: JSON.stringify({ section, force }),
    })
  },
  apiBase: API_BASE,

  async checkHealth(): Promise<BackendHealth | null> {
    try {
      return await fetchJson<BackendHealth>('/api/health', undefined, 3000)
    } catch {
      return null
    }
  },

  async getModelCatalog(online: boolean): Promise<ModelCatalog> {
    if (online) {
      try {
        const data = await fetchJson<ModelCatalog>('/api/models')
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
      const data = await fetchJson<{ tasks: RelayTask[] }>('/api/tasks')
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
      const qs = laneId ? `?laneId=${encodeURIComponent(laneId)}` : ''
      return fetchJson<DiffReport>(`/api/tasks/${id}/diff${qs}`, { signal }, 12000)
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
      const qs = new URLSearchParams({ path: filePath })
      if (laneId) qs.set('laneId', laneId)
      const data = await fetchJson<{ path: string; content: string }>(
        `/api/tasks/${id}/file?${qs.toString()}`
      )
      return data.content
    }
    return `// 离线沙盒模式：连接后端后可读取 ${filePath}`
  },

  async getWorkspaceTree(
    online: boolean,
    id: string,
    laneId?: string | null
  ): Promise<WorkspaceTreeResponse> {
    if (online) {
      const qs = laneId ? `?laneId=${encodeURIComponent(laneId)}` : ''
      return fetchJson<WorkspaceTreeResponse>(`/api/tasks/${id}/tree${qs}`)
    }
    return { root: '', totalEntries: 0, truncated: false, tree: [] }
  },

  async openInLocalSystem(
    online: boolean,
    id: string,
    options: { relPath?: string; laneId?: string | null; mode: 'explorer' | 'terminal' | 'editor' }
  ): Promise<void> {
    if (!online) return
    await fetchJson(`/api/tasks/${id}/open`, {
      method: 'POST',
      body: JSON.stringify({
        relPath: options.relPath || '',
        laneId: options.laneId || '',
        mode: options.mode,
      }),
    })
  },

  async pickLocalDirectory(online: boolean): Promise<string | null> {
    if (typeof window !== 'undefined' && window.desktopAPI?.pickDirectory) {
      return window.desktopAPI.pickDirectory()
    }
    if (online) {
      const res = await fetchJson<{ path: string | null }>(
        '/api/fs/pick-directory',
        { method: 'POST', body: JSON.stringify({}) },
        120000
      )
      return res.path
    }
    return null
  },

  subscribeEvents(
    onSnapshot?: (
      id: string,
      status: string,
      updatedAt: string,
      members?: { author?: string; reviewer?: string | null }
    ) => void,
    onReconnect?: () => void,
    onConnection?: (ready: boolean) => void
  ): () => void {
    let connected = false
    return observationStream(
      `${API_BASE}/api/events`,
      (es) => {
        if (onSnapshot) {
          const receive = (name: string, handle: (value: Record<string, unknown>) => void) => {
            es.addEventListener(name, (event) => {
              let detail: Record<string, unknown>
              try {
                detail = JSON.parse((event as MessageEvent).data)
              } catch {
                return
              }
              if (validGlobalEvent(name, detail)) handle(detail)
            })
          }
          receive('orchestration_terminal', (detail) =>
            window.dispatchEvent(new CustomEvent('neko:terminal', { detail }))
          )
          receive('relay_state', (detail) => {
            if (es.readyState !== EventSource.CLOSED) applyRelayState(detail)
          })
          receive('orchestration_summary', (detail) =>
            window.dispatchEvent(new CustomEvent('neko:call-summary', { detail }))
          )
          receive('orchestration_snapshot', ({ taskId, status, updatedAt, members }) => {
            if (typeof taskId === 'string' && typeof status === 'string' && typeof updatedAt === 'string')
              onSnapshot(taskId, status, updatedAt, members as Parameters<NonNullable<typeof onSnapshot>>[3])
          })
        }
      },
      (ready) => {
        if (!ready) clearRelayState()
        onConnection?.(ready)
        if (ready && connected) onReconnect?.()
        if (ready) connected = true
      }
    )
  },
}
