import {observationStream} from './observation';
import {
  BackendHealth,
  DEFAULT_MODEL_CATALOG,
  DiffReport,
  HandoffMode,
  InlineComment,
  ModelCatalog,
  NekoModelId,
  ParsedFileBlock,
  ReasoningEffort,
  RelayTask,
  ReviewChecklistItem,
  TerminalLogEntry,
  WorkflowTopology,
  WorkspaceTreeResponse
} from '../types/relay';

function resolveApiBase(): string {
  const envBase = import.meta.env.VITE_API_BASE as string | undefined;
  if (envBase) return envBase;
  if(typeof window!=='undefined'&&/^https?:$/.test(window.location.protocol)){
    const location=window.location;
    return location.origin;
  }
  return 'http://localhost:3456';
}

const API_BASE = resolveApiBase();
const SANDBOX_STORAGE_KEY = 'neko_gpt_relay_sandbox_tasks_v2';

export function parseGptFileBlocks(raw: string): ParsedFileBlock[] {
  const results: ParsedFileBlock[] = [];
  if (!raw.trim()) return results;

  const blockRegex = /<<<FILE:\s*([^\n>]+?)>>>\r?\n([\s\S]*?)<<<END_FILE>>>/g;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(raw)) !== null) {
    const cleanPath = match[1].trim().replace(/^['"`]|['"`]$/g, '');
    let body = match[2];
    const fenced = body.match(/^\s*```[^\n]*\r?\n([\s\S]*?)\r?\n```\s*$/);
    if (fenced) {
      body = fenced[1] + '\n';
    }
    results.push({
      path: cleanPath,
      content: body,
      lines: body.split(/\r?\n/).length
    });
  }
  return results;
}

async function loadSandboxTasks(): Promise<RelayTask[]> {
  try {
    const raw = localStorage.getItem(SANDBOX_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as RelayTask[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // ignore
  }
  return [];
}

function saveSandboxTasks(tasks: RelayTask[]): void {
  try {
    localStorage.setItem(SANDBOX_STORAGE_KEY, JSON.stringify(tasks));
  } catch {
    // ignore
  }
}

export async function resetSandboxData(): Promise<RelayTask[]> {
  localStorage.removeItem(SANDBOX_STORAGE_KEY);
  return [];
}

export async function fetchJson<T>(path: string, init?: RequestInit, timeoutMs = init?.method==='POST'?15000:8000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    timeoutMs
  );
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers || {})
      },
      signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error((errBody as { error?: string }).error || `HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export const relayApi = {
  treeFor(workspacePath: string) {
    return fetchJson<WorkspaceTreeResponse>('/api/workspace/tree', {
      method: 'POST',
      body: JSON.stringify({ workspacePath })
    });
  },
  upload(id: string, data: string, signal: AbortSignal) {
    return fetchJson<{ id: string }>('/api/tasks/' + encodeURIComponent(id) + '/attachments', {
      method: 'POST',
      body: JSON.stringify({ data }),
      signal
    });
  },
  stopRetro(id: string) {
    return fetchJson('/api/tasks/' + encodeURIComponent(id) + '/stop-retro', {
      method: 'POST',
      body: '{}'
    });
  },
  project<T>(id: string, body: object) {
    return fetchJson<T>('/api/tasks/' + encodeURIComponent(id) + '/project', {
      method: 'POST',
      body: JSON.stringify(body)
    });
  },
  async catModels(proxyPort = 0) {
    return (
      await fetchJson<{ models: { id: string; label: string }[] }>('/api/cat-models', {
        method: 'POST',
        body: JSON.stringify({ proxyPort })
      })
    ).models;
  },
  assign(body: object) {
    return fetchJson<{ planner: string; worker: string; reviewer: string; note: string }>(
      '/api/assign',
      { method: 'POST', body: JSON.stringify(body) }
    );
  },
  limits(id: string, section?: 'codex' | 'neko' | 'money' | 'history', force = false) {
    return fetchJson<{
      taskId?: string;
      retroUsage?: { model: string; usage?: { input: number; output: number } }[];
      performance?: Array<{
        model: string;
        role: string;
        level: string;
        attempts: number;
        successes: number;
        reworks: number;
        tokens: number;
        metered: number;
        score: number;
      }>;
      source?: string;
      planType?: string;
      resetCredits?: number;
      neko?: string;
      nekoSource?: string;
      nekoAt?: string;
      money?: {
        error?: string;
        at?: number;
        coupons?: number | null;
        bill?: {
          date: string;
          posted: boolean;
          pretax: number;
          cash: number;
          offset: number;
        } | null;
      };
      windows?: { used: number; minutes: number; reset: number }[];
      at?: string;
    }>('/api/tasks/' + encodeURIComponent(id) + '/limits', {
      method: 'POST',
      body: JSON.stringify({ section, force })
    });
  },
  chat(id: string, body: object, signal: AbortSignal) {
    return fetch(API_BASE + '/api/tasks/' + encodeURIComponent(id) + '/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal
    }).then(async (r) => {
      const v = await r.json();
      if (!r.ok) throw Error(v.error || '发送失败');
      return v as {
        skills?: string[];
        cards?: boolean;
        text: string;
        model: string;
        reasoningEffort?: ReasoningEffort;
        usage?: import('../types/relay').Usage;
      };
    });
  },
  checkBridge(proxyPort: number) {
    return fetchJson<{ dsh: boolean }>('/api/check-bridge', {
      method: 'POST',
      body: JSON.stringify({ proxyPort })
    });
  },
  async resumeTeam(
    id: string,
    expectedUpdatedAt: string,
    model: string,
    proxyPort: number,
    fishReasoningEffort?: ReasoningEffort
  ) {
    const result = await fetchJson<{ task: RelayTask }>('/api/tasks/' + id + '/resume-team', {
      method: 'POST',
      body: JSON.stringify({
        expectedUpdatedAt,
        model,
        proxyPort,
        ...(fishReasoningEffort ? { fishReasoningEffort } : {})
      })
    });
    return result.task;
  },
  apiBase: API_BASE,

  async checkHealth(): Promise<BackendHealth | null> {
    try {
      return await fetchJson<BackendHealth>('/api/health', undefined, 3000);
    } catch {
      return null;
    }
  },

  async getModelCatalog(online: boolean): Promise<ModelCatalog> {
    if (online) {
      try {
        const data = await fetchJson<ModelCatalog>('/api/models');
        return {
          ...DEFAULT_MODEL_CATALOG,
          ...data,
          reasoningEfforts: data.reasoningEfforts?.length
            ? data.reasoningEfforts
            : DEFAULT_MODEL_CATALOG.reasoningEfforts,
          gptModels: data.gptModels?.length ? data.gptModels : DEFAULT_MODEL_CATALOG.gptModels,
          nekoModels: data.nekoModels ?? DEFAULT_MODEL_CATALOG.nekoModels
        };
      } catch {
        return DEFAULT_MODEL_CATALOG;
      }
    }
    return DEFAULT_MODEL_CATALOG;
  },

  async listTasks(online: boolean): Promise<RelayTask[]> {
    if (online) {
      const data = await fetchJson<{ tasks: RelayTask[] }>('/api/tasks');
      return data.tasks;
    }
    return loadSandboxTasks();
  },

  async createTask(
    online: boolean,
    input: {
      title: string;
      command: string;
      workspacePath: string;
      libraryIds?: string[];
      images?: string[];
      topology: WorkflowTopology;
      team?: import('../types/relay').TeamOptions;
      proxyPort?: number;
      handoffMode: HandoffMode;
      needsFrontend: boolean;
      gptTarget: 'desktop' | 'web' | 'codex';
      nekoModel: NekoModelId;
      gptModel: string;
      gptReasoningEffort: ReasoningEffort;
      fanoutModels?: Array<{
        agentType: 'neko' | 'gpt';
        model: string;
        reasoningEffort?: ReasoningEffort;
      }>;
    }
  ): Promise<RelayTask> {
    if (online) {
      const data = await fetchJson<{ task: RelayTask }>(
        '/api/tasks',
        {
          method: 'POST',
          body: JSON.stringify(input)
        },
        120000
      );
      return data.task;
    }
    const now = new Date().toISOString();
    const tasks = await loadSandboxTasks();
    const newTask: RelayTask = {
      id: `task-${Date.now().toString(36)}`,
      title: input.title,
      command: input.command,
      workspacePath: input.workspacePath,
      topology: input.topology,
      handoffMode: input.handoffMode,
      needsFrontend: input.needsFrontend,
      gptTarget: input.gptTarget,
      nekoModel: input.nekoModel,
      gptModel: input.gptModel,
      gptReasoningEffort: input.gptReasoningEffort,
      lanes: [],
      stage: input.topology === 'fanout' ? 'GPT_WORKING' : 'NEKO_WORKING',
      nekoSummary: '',
      gptSummary: '',
      handoffPrompt: '',
      artifacts: [],
      timeline: [
        {
          id: `evt-${Date.now()}`,
          timestamp: now,
          actor: 'user',
          title: '创建任务',
          detail: input.command
        }
      ],
      reviewChecklist: [
        { id: 'chk-1', label: '架构契约与功能实现达标', checked: false },
        { id: 'chk-2', label: '代码 Diff 与测试通过', checked: false }
      ],
      createdAt: now,
      updatedAt: now
    };
    const next = [newTask, ...tasks];
    saveSandboxTasks(next);
    return newTask;
  },

  async patchTask(
    online: boolean,
    id: string,
    patch: Partial<
      Pick<
        RelayTask,
        | 'topology'
        | 'handoffMode'
        | 'needsFrontend'
        | 'gptTarget'
        | 'nekoModel'
        | 'gptModel'
        | 'gptReasoningEffort'
        | 'reviewChecklist'
      >
    >
  ): Promise<RelayTask> {
    if (online) {
      const data = await fetchJson<{ task: RelayTask }>(`/api/tasks/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch)
      });
      return data.task;
    }
    const tasks = await loadSandboxTasks();
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error('未找到任务');
    const updated: RelayTask = {
      ...tasks[idx],
      ...patch,
      updatedAt: new Date().toISOString()
    };
    tasks[idx] = updated;
    saveSandboxTasks(tasks);
    return updated;
  },

  async completeNekoStage(
    online: boolean,
    id: string,
    payload: { nekoSummary: string; needsFrontend: boolean }
  ): Promise<RelayTask> {
    if (online) {
      const data = await fetchJson<{ task: RelayTask }>(`/api/tasks/${id}/neko-complete`, {
        method: 'POST',
        body: JSON.stringify({
          ...payload,
          autoLaunchGpt: true
        })
      });
      return data.task;
    }
    const tasks = await loadSandboxTasks();
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error('未找到任务');
    const t = tasks[idx];
    const now = new Date().toISOString();
    const updated: RelayTask = {
      ...t,
      nekoSummary: payload.nekoSummary,
      needsFrontend: payload.needsFrontend,
      stage: t.handoffMode === 'auto' ? 'GPT_WORKING' : 'WAITING_HANDOFF_APPROVAL',
      updatedAt: now
    };
    tasks[idx] = updated;
    saveSandboxTasks(tasks);
    return updated;
  },

  async handoffToGpt(
    online: boolean,
    id: string,
    target: 'desktop' | 'web' | 'codex',
    promptText: string
  ): Promise<RelayTask> {
    if (target !== 'codex' && promptText) {
      try {
        await navigator.clipboard.writeText(promptText);
      } catch {
        // ignore
      }
    }

    if (online) {
      const data = await fetchJson<{ task: RelayTask }>(`/api/tasks/${id}/handoff-to-gpt`, {
        method: 'POST',
        body: JSON.stringify({
          launchClient: true,
          copyToClipboard: target !== 'codex',
          target
        })
      });
      return data.task;
    }

    if (target === 'desktop') {
      if(window.desktopAPI)await window.desktopAPI.openExternal('chatgpt://');
      else window.location.href = 'chatgpt://';
    } else if (target === 'web') {
      if(window.desktopAPI)await window.desktopAPI.openExternal('https://chatgpt.com/');
      else window.open('https://chatgpt.com/', '_blank', 'noopener,noreferrer');
    }

    const tasks = await loadSandboxTasks();
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error('未找到任务');
    const updated: RelayTask = {
      ...tasks[idx],
      gptTarget: target,
      stage: 'GPT_WORKING',
      updatedAt: new Date().toISOString()
    };
    tasks[idx] = updated;
    saveSandboxTasks(tasks);
    return updated;
  },

  async launchFanoutLanes(
    online: boolean,
    id: string,
    lanes: Array<{
      agentType: 'neko' | 'gpt';
      model: string;
      reasoningEffort?: ReasoningEffort;
    }>
  ): Promise<RelayTask> {
    if (!online) {
      throw new Error('横向 Git Worktree 并行赛马需连接 :3456 本地后端运行');
    }
    const data = await fetchJson<{ task: RelayTask }>(
      `/api/tasks/${id}/fanout`,
      {
        method: 'POST',
        body: JSON.stringify({ lanes })
      },
      120000
    );
    return data.task;
  },

  async cancelDispatch(id: string, expectedUpdatedAt: string): Promise<RelayTask> {
    const data = await fetchJson<{ task: RelayTask }>('/api/tasks/' + id + '/cancel', {
      method: 'POST',
      body: JSON.stringify({ expectedUpdatedAt })
    });
    return data.task;
  },

  async adoptLane(online: boolean, id: string, laneId: string): Promise<RelayTask> {
    if (!online) {
      throw new Error('采纳合并 Worktree 需连接 :3456 本地后端');
    }
    const data = await fetchJson<{ task: RelayTask }>(
      `/api/tasks/${id}/lanes/${encodeURIComponent(laneId)}/adopt`,
      { method: 'POST', body: JSON.stringify({}) },
      120000
    );
    return data.task;
  },

  async getDiff(online: boolean, id: string, laneId?: string | null,signal?:AbortSignal): Promise<DiffReport> {
    if (online) {
      const qs = laneId ? `?laneId=${encodeURIComponent(laneId)}` : '';
      return fetchJson<DiffReport>(`/api/tasks/${id}/diff${qs}`, {signal}, 12000);
    }
    return {
      isGitRepo: false,
      branch: null,
      summary: { filesChanged: 0, additions: 0, deletions: 0 },
      files: []
    };
  },

  async getLogs(online: boolean, id: string, laneId?: string | null): Promise<TerminalLogEntry[]> {
    if (online) {
      const qs = laneId ? `?laneId=${encodeURIComponent(laneId)}` : '';
      const data = await fetchJson<{ logs: TerminalLogEntry[] }>(`/api/tasks/${id}/logs${qs}`);
      return data.logs;
    }
    return [];
  },

  async applyGptResponse(
    online: boolean,
    id: string,
    rawResponse: string,
    gptSummary: string
  ): Promise<{ task: RelayTask; writtenFiles: string[] }> {
    if (online) {
      return fetchJson<{ task: RelayTask; writtenFiles: string[] }>(`/api/tasks/${id}/gpt-apply`, {
        method: 'POST',
        body: JSON.stringify({
          rawResponse,
          gptSummary,
          runSmokeCheck: true
        })
      });
    }
    const parsed = parseGptFileBlocks(rawResponse);
    const tasks = await loadSandboxTasks();
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error('未找到任务');
    const updated: RelayTask = {
      ...tasks[idx],
      stage: 'IN_REVIEW',
      gptSummary: gptSummary || `已解析 ${parsed.length} 个文件`,
      updatedAt: new Date().toISOString()
    };
    tasks[idx] = updated;
    saveSandboxTasks(tasks);
    return { task: updated, writtenFiles: parsed.map((p) => p.path) };
  },

  async readWorkspaceFile(
    online: boolean,
    id: string,
    filePath: string,
    laneId?: string | null
  ): Promise<string> {
    if (online) {
      const qs = new URLSearchParams({ path: filePath });
      if (laneId) qs.set('laneId', laneId);
      const data = await fetchJson<{ path: string; content: string }>(
        `/api/tasks/${id}/file?${qs.toString()}`
      );
      return data.content;
    }
    return `// 离线沙盒模式：连接后端后可读取 ${filePath}`;
  },

  async getWorkspaceTree(
    online: boolean,
    id: string,
    laneId?: string | null
  ): Promise<WorkspaceTreeResponse> {
    if (online) {
      const qs = laneId ? `?laneId=${encodeURIComponent(laneId)}` : '';
      return fetchJson<WorkspaceTreeResponse>(`/api/tasks/${id}/tree${qs}`);
    }
    return { root: '', totalEntries: 0, truncated: false, tree: [] };
  },

  async openInLocalSystem(
    online: boolean,
    id: string,
    options: { relPath?: string; laneId?: string | null; mode: 'explorer' | 'terminal' | 'editor' }
  ): Promise<void> {
    if (!online) return;
    await fetchJson(`/api/tasks/${id}/open`, {
      method: 'POST',
      body: JSON.stringify({
        relPath: options.relPath || '',
        laneId: options.laneId || '',
        mode: options.mode
      })
    });
  },

  async pickLocalDirectory(online: boolean): Promise<string | null> {
    if (typeof window !== 'undefined' && window.desktopAPI?.pickDirectory) {
      return window.desktopAPI.pickDirectory();
    }
    if (online) {
      const res = await fetchJson<{ path: string | null }>(
        '/api/fs/pick-directory',
        { method: 'POST', body: JSON.stringify({}) },
        120000
      );
      return res.path;
    }
    return null;
  },

  async submitReview(
    online: boolean,
    id: string,
    decision: 'approve' | 'reject_to_neko' | 'reject_to_gpt',
    note: string,
    checklist: ReviewChecklistItem[],
    inlineComments: InlineComment[] = [],
    expectedUpdatedAt?: string
  ): Promise<RelayTask> {
    if (online) {
      const data = await fetchJson<{ task: RelayTask }>(`/api/tasks/${id}/review`, {
        method: 'POST',
        body: JSON.stringify({ decision, note, inlineComments, checklist, expectedUpdatedAt })
      });
      return data.task;
    }

    const tasks = await loadSandboxTasks();
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error('未找到任务');
    const stageMap = {
      approve: 'APPROVED',
      reject_to_neko: 'NEKO_WORKING',
      reject_to_gpt: 'GPT_WORKING'
    } as const;
    const updated: RelayTask = {
      ...tasks[idx],
      stage: stageMap[decision],
      reviewNote: note,
      reviewChecklist: checklist,
      updatedAt: new Date().toISOString()
    };
    tasks[idx] = updated;
    saveSandboxTasks(tasks);
    return updated;
  },

  subscribeEvents(
    onTaskUpdated: (task: RelayTask) => void,
    onTaskLog?: (entry: TerminalLogEntry) => void,
    onStream?: (e: MessageEvent) => void,
    onSnapshot?: (id: string, status: string, updatedAt: string, members?: { author?: string; reviewer?: string | null }) => void,
    onReconnect?: () => void,
    onConnection?: (ready:boolean)=>void
  ): () => void {
    let connected=false;
    return observationStream(`${API_BASE}/api/events`,es=>{
    if (onSnapshot) {
      const receive=(name:string,handle:(value:Record<string,unknown>)=>void)=>{
        es.addEventListener(name,event=>{
          let detail;
          try{detail=JSON.parse((event as MessageEvent).data)}catch{return}
          if(detail&&typeof detail==='object'&&!Array.isArray(detail))handle(detail);
        });
      };
      receive('orchestration_terminal',detail=>window.dispatchEvent(new CustomEvent('neko:terminal',{detail})));
      receive('channel_activity',detail=>window.dispatchEvent(new CustomEvent('neko:channel-activity',{detail})));
      receive('orchestration_summary',detail=>window.dispatchEvent(new CustomEvent('neko:call-summary',{detail})));
      receive('orchestration_snapshot',({taskId,status,updatedAt,members})=>{
        if(typeof taskId==='string'&&typeof status==='string'&&typeof updatedAt==='string')
          onSnapshot(taskId,status,updatedAt,members as Parameters<NonNullable<typeof onSnapshot>>[3]);
      });
    }
    if (onStream) {
      es.addEventListener('chat_delta', onStream);
      es.addEventListener('team_step_delta', onStream);
    }
    es.addEventListener('task_updated', (e) => {
      try {
        const payload = JSON.parse((e as MessageEvent).data) as { task?: RelayTask };
        if (payload.task) onTaskUpdated(payload.task);
      } catch {
        // ignore
      }
    });
    if (onTaskLog) {
      es.addEventListener('task_log', (e) => {
        try {
          const entry = JSON.parse((e as MessageEvent).data) as TerminalLogEntry;
          if (entry && entry.taskId) onTaskLog(entry);
        } catch {
          // ignore
        }
      });
    }
    },ready=>{
      onConnection?.(ready);
      if(ready&&connected)onReconnect?.();
      if(ready)connected=true;
    });
  }
};
