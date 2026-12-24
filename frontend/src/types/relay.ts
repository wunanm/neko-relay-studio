export type TaskStage =
  | 'CREATED'
  | 'NEKO_WORKING'
  | 'WAITING_HANDOFF_APPROVAL'
  | 'GPT_WORKING'
  | 'SELECT_LANE'
  | 'FAILED'
  | 'IN_REVIEW'
  | 'REJECTED'
  | 'APPROVED';

export type HandoffMode = 'auto' | 'gate';
export type WorkflowTopology = 'relay' | 'fanout' | 'hybrid';
export type NekoModelId = 'carbon' | 'neon' | 'hydrogen' | 'helium';
export type ReasoningEffort =
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra'
  | 'persistent';

export interface NekoModelSpec {
  id: NekoModelId;
  label: string;
  fullName: string;
  tagline: string;
}

export interface GptModelSpec {
  id: string;
  label: string;
  tagline: string;
  defaultEffort: ReasoningEffort;
  efforts?: ReasoningEffort[];
  hidden?: boolean;
  contextWindow?: number;
}

export interface ModelCatalog {
  agents?: {
    kimi?: boolean;
    acp?: boolean;
    nekoAcp?: boolean;
    codex: boolean;
    neko: boolean;
    desktop: boolean;
    dsh: boolean;
    others: string[];
  };
  nekoModels: NekoModelSpec[];
  gptModels: GptModelSpec[];
  reasoningEfforts: ReasoningEffort[];
}

export const DEFAULT_MODEL_CATALOG: ModelCatalog = {
  nekoModels: [
    {
      id: 'carbon',
      label: '碳猫猫 · Carbon',
      fullName: 'Gemini 4 Carbon',
      tagline: '深度架构与复杂前端'
    },
    {
      id: 'neon',
      label: '氖猫猫 · Neon',
      fullName: 'Gemini 4 Neon',
      tagline: '旗舰全能与灵动审美'
    },
    {
      id: 'hydrogen',
      label: '氢猫猫 · Hydrogen',
      fullName: 'Gemini 4 Hydrogen',
      tagline: '极速响应与轻量页面'
    },
    {id:'helium',label:'氦猫猫 · Helium',fullName:'Gemini Helium',tagline:'哈基米 · Antigravity'}
  ],
  gptModels: [
    {
      id: 'gpt-6.3-astra',
      label: 'GPT-6.3-Astra',
      tagline: '旗舰推理与复杂后端',
      defaultEffort: 'high'
    },
    {
      id: 'gpt-6.2-sol',
      label: 'GPT-6.2-Sol',
      tagline: '极速主力与高频联调',
      defaultEffort: 'medium'
    },
    {
      id: 'gpt-6.2-astra',
      label: 'GPT-6.2-Astra',
      tagline: '深思工程与严谨收尾',
      defaultEffort: 'high'
    },
    {
      id: 'gpt-reserve',
      label: 'GPT-Reserve',
      tagline: '轻巧省流与快速脚本',
      defaultEffort: 'medium'
    },
    {
      id: 'gpt-6.1-terra',
      label: 'GPT-6.1-Terra',
      tagline: '多模态与综合任务',
      defaultEffort: 'medium'
    },
    {
      id: 'gpt-6.1-sol',
      label: 'GPT-6.1-Sol',
      tagline: '稳健均衡与测试',
      defaultEffort: 'medium'
    }
  ],
  reasoningEfforts: ['low', 'medium', 'high', 'xhigh']
};

export interface RelayLane {
  id: string;
  label: string;
  agentType: 'neko' | 'gpt';
  model: string;
  reasoningEffort?: ReasoningEffort;
  workspacePath: string;
  branch?: string | null;
  isolationMode?: string;
  status: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'ADOPTED';
  summary?: string;
  writtenFiles?: string[];
  updatedAt: string;
}

export interface ArtifactItem {
  path: string;
  author: 'neko' | 'gpt' | 'dsh';
  kind: 'doc' | 'frontend' | 'backend' | 'test' | 'script';
  summary: string;
  updatedAt: string;
}

export interface TimelineEvent {
  member?: string;
  id: string;
  timestamp: string;
  actor: 'user' | 'neko' | 'gpt' | 'system';
  title: string;
  detail?: string;
}

export interface ReviewChecklistItem {
  id: string;
  label: string;
  checked: boolean;
}

export type Usage = { input: number; output: number; cached?: number };
export type Step = { role: string; note: string; at: string; model?: string; usage?: Usage };
export interface TeamOptions {
  members?: string[];
  auto?: boolean;
  difficulty?: string;
  solo?: boolean;
  meeting?: boolean;
  planner?: string;
  reviewer?: string;
  reuse?: boolean;
  cap?: number;
  retro?: boolean;
  retroMode?: string;
  personal?: boolean;
  useRules?: boolean;
  fishMode?: 'auto'|'direct'|'harness'|'switch';
  fishReasoningEffort?: ReasoningEffort;
  directBailian?: boolean;
  blindReview?: boolean;
  rules?: Record<string, string>;
  budget?: { limit: number | null; meeting: number; fixes: number; estimate?: number };
  lessons?: string[];
  worker: string;
  maxFixes: number;
  files: string[];
}
export interface RelayTask {
  legacyArchive?:boolean;
  collaborationRecords?:string[][];
  proxyPort?: number;
  team?: TeamOptions & {
    phase: string;
    calls: number;
    fixes: number;
    paused: boolean;
    previous?: Step[];
    events: Step[];
  };
  id: string;
  title: string;
  command: string;
  workspacePath: string;
  topology?: WorkflowTopology;
  handoffMode: HandoffMode;
  needsFrontend: boolean;
  nekoModel?: NekoModelId;
  gptModel?: string;
  gptReasoningEffort?: ReasoningEffort;
  lanes?: RelayLane[];
  winningLaneId?: string | null;
  stage: TaskStage;
  codexRunning?: boolean;
  delivery?: { passed: boolean; checks: number } | null;
  nekoSummary: string;
  gptSummary: string;
  handoffPrompt: string;
  gptTarget: 'desktop' | 'web' | 'codex';
  artifacts: ArtifactItem[];
  timeline: TimelineEvent[];
  reviewChecklist: ReviewChecklistItem[];
  reviewNote?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DiffLine {
  noNewline?:boolean;
  type: 'context' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  status: 'M' | 'A' | 'D' | 'U';
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface DiffReport {
  isGitRepo: boolean;
  branch: string | null;
  summary: {
    filesChanged: number;
    additions: number;
    deletions: number;
  };
  files: DiffFile[];
}

export interface InlineComment {
  source?: 'snapshot' | 'worktree';
  attemptId?: string;
  side?: 'old' | 'new';
  id: string;
  path: string;
  line: number;
  content?: string;
  comment: string;
}

export interface TerminalLogEntry {
  id: string;
  taskId: string;
  laneId: string | null;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  timestamp: string;
}

export interface BackendHealth {
  worker?:boolean;
  ok: boolean;
  service: string;
  version: string;
  bridges: {
    neko: {
      connected: boolean;
      configured?: boolean;
      lastRpc?: { success: boolean; at: string } | null;
      mode: string;
      lsAddress: string | null;
    };
    gpt: {
      mode: string;
      platform: string;
      clipboardSupported: boolean;
    };
  };
}

export interface ParsedFileBlock {
  path: string;
  content: string;
  lines: number;
}

export interface FileTreeNode {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  size?: number;
  mtime?: string | null;
  author?: 'neko' | 'gpt' | null;
  children?: FileTreeNode[];
}

export interface WorkspaceTreeResponse {
  root: string;
  totalEntries: number;
  truncated: boolean;
  tree: FileTreeNode[];
}

declare global {
  type ShellEvent = {id:string;slot?:number;sessionId?:string;seq:number;chunk?:string;exitCode?:number};
}
export interface DesktopBridgeAPI {
  maintenance?: (body:Record<string,unknown>)=>Promise<unknown>;
  extensions?: (body:Record<string,unknown>)=>Promise<unknown>;
  phone?: (body:Record<string,unknown>)=>Promise<unknown>;
  project?: (body:Record<string,unknown>)=>Promise<unknown>;
  members?: (body:Record<string,unknown>)=>Promise<unknown>;
  terminalPosition?: (body?:{task:string;call:string}|null)=>Promise<{task:string;call:string}|null|undefined>;
  terminal?: (body:{op:string;id:string;slot?:number;callId?:string;sessionId?:string;data?:string;rows?:number;cols?:number})=>Promise<(ShellEvent & {shell:string;tail:string;cwd:string;callId:string;preview:boolean})|null>;
  onTerminal?: (callback:(event:ShellEvent)=>void)=>()=>void;
  onPreviewFailure?: (callback: (frameName: string) => void) => () => void;
  isDesktop: boolean;
  inspectElement?: (target:{name:string;x:number;y:number})=>Promise<{left:number;top:number;width:number;height:number}>;
  pickElement?: (target:{name:string;x:number;y:number})=>Promise<{image:string;text:string}>;
  pickDirectory: () => Promise<string | null>;
  openExternal: (url: string) => Promise<void>;
}

declare global {
  interface Window {
    desktopAPI?: DesktopBridgeAPI;
  }
}
