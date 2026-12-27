export type TaskStage =
  | 'CREATED'
  | 'NEKO_WORKING'
  | 'WAITING_HANDOFF_APPROVAL'
  | 'GPT_WORKING'
  | 'SELECT_LANE'
  | 'FAILED'
  | 'IN_REVIEW'
  | 'REJECTED'
  | 'APPROVED'

export type HandoffMode = 'auto' | 'gate'
export type WorkflowTopology = 'relay' | 'fanout' | 'hybrid'
export type NekoModelId = 'carbon' | 'neon' | 'hydrogen' | 'helium'
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent'

export interface NekoModelSpec {
  id: NekoModelId
  label: string
  fullName: string
  tagline: string
}

export interface GptModelSpec {
  id: string
  label: string
  tagline: string
  defaultEffort: ReasoningEffort
  efforts?: ReasoningEffort[]
  hidden?: boolean
  contextWindow?: number
}

export interface ModelCatalog {
  agents?: {
    kimi?: boolean
    acp?: boolean
    nekoAcp?: boolean
    codex: boolean
    neko: boolean
    desktop: boolean
    dsh: boolean
    others: string[]
  }
  nekoModels: NekoModelSpec[]
  gptModels: GptModelSpec[]
  reasoningEfforts: ReasoningEffort[]
}

export interface RelayLane {
  id: string
  label: string
  agentType: 'neko' | 'gpt'
  model: string
  reasoningEffort?: ReasoningEffort
  workspacePath: string
  branch?: string | null
  isolationMode?: string
  status: 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED' | 'ADOPTED'
  summary?: string
  writtenFiles?: string[]
  updatedAt: string
}

export interface ArtifactItem {
  path: string
  author: 'neko' | 'gpt' | 'dsh'
  kind: 'doc' | 'frontend' | 'backend' | 'test' | 'script'
  summary: string
  updatedAt: string
}

export interface TimelineEvent {
  member?: string
  id: string
  timestamp: string
  actor: 'user' | 'neko' | 'gpt' | 'system'
  title: string
  detail?: string
}

export interface ReviewChecklistItem {
  id: string
  label: string
  checked: boolean
}

export type Usage = { input: number; output: number; cached?: number }
export type Step = { role: string; note: string; at: string; model?: string; usage?: Usage }
export interface TeamOptions {
  members?: string[]
  auto?: boolean
  difficulty?: string
  solo?: boolean
  meeting?: boolean
  planner?: string
  reviewer?: string
  reuse?: boolean
  cap?: number
  retro?: boolean
  retroMode?: string
  personal?: boolean
  useRules?: boolean
  fishMode?: 'auto' | 'direct' | 'harness' | 'switch'
  fishReasoningEffort?: ReasoningEffort
  directBailian?: boolean
  blindReview?: boolean
  rules?: Record<string, string>
  budget?: { limit: number | null; meeting: number; fixes: number; estimate?: number }
  lessons?: string[]
  worker: string
  maxFixes: number
  files: string[]
}
export interface RelayTask {
  legacyArchive?: boolean
  collaborationRecords?: string[][]
  proxyPort?: number
  team?: TeamOptions & {
    phase: string
    calls: number
    fixes: number
    paused: boolean
    previous?: Step[]
    events: Step[]
  }
  id: string
  title: string
  command: string
  workspacePath: string
  topology?: WorkflowTopology
  handoffMode: HandoffMode
  needsFrontend: boolean
  nekoModel?: NekoModelId
  gptModel?: string
  gptReasoningEffort?: ReasoningEffort
  lanes?: RelayLane[]
  winningLaneId?: string | null
  stage: TaskStage
  codexRunning?: boolean
  delivery?: { passed: boolean; checks: number } | null
  nekoSummary: string
  gptSummary: string
  handoffPrompt: string
  gptTarget: 'desktop' | 'web' | 'codex'
  artifacts: ArtifactItem[]
  timeline: TimelineEvent[]
  reviewChecklist: ReviewChecklistItem[]
  reviewNote?: string
  createdAt: string
  updatedAt: string
}

export interface DiffLine {
  noNewline?: boolean
  type: 'context' | 'add' | 'del'
  oldLine: number | null
  newLine: number | null
  content: string
}

export interface DiffHunk {
  header: string
  lines: DiffLine[]
}

export interface DiffFile {
  path: string
  status: 'M' | 'A' | 'D' | 'U'
  additions: number
  deletions: number
  hunks: DiffHunk[]
}

export interface DiffReport {
  isGitRepo: boolean
  branch: string | null
  summary: {
    filesChanged: number
    additions: number
    deletions: number
  }
  files: DiffFile[]
}

export interface InlineComment {
  source?: 'snapshot' | 'worktree'
  attemptId?: string
  side?: 'old' | 'new'
  id: string
  path: string
  line: number
  content?: string
  comment: string
}

export interface BackendHealth {
  worker?: boolean
  ok: boolean
  service: string
  version: string
  bridges: {
    neko: {
      connected: boolean
      configured?: boolean
      lastRpc?: { success: boolean; at: string } | null
      mode: string
      lsAddress: string | null
    }
    gpt: {
      mode: string
      platform: string
      clipboardSupported: boolean
    }
  }
}

export interface ParsedFileBlock {
  path: string
  content: string
  lines: number
}

export interface FileTreeNode {
  name: string
  path: string
  kind: 'dir' | 'file'
  size?: number
  mtime?: string | null
  author?: 'neko' | 'gpt' | null
  children?: FileTreeNode[]
}

export interface WorkspaceTreeResponse {
  root: string
  totalEntries: number
  truncated: boolean
  tree: FileTreeNode[]
}
