import type { executeNativeTool } from '../../nativeToolExecution.mts'
import type { ToolCall } from './completion.mts'

export type ToolContext = Omit<Parameters<typeof executeNativeTool>[2], 'root' | 'signal' | 'buildInputs'> & {
  buildInputs?: string[]
  assigned: string[]
  toolName?: string
  test?: string
}
export type Message = { role: string; content: string; tool_calls?: ToolCall[]; tool_call_id?: string }
export type NativeToolRequest = {
  native: {
    onEvent: (event: object) => void
    workspacePath: string
    output?: { tool: (name: string, ok: boolean, details: object) => void }
    onThread: (id: string) => void
    threadId?: string
  }
  signal: AbortSignal
  quote?: { inputLimit: number; outputLimit: number } | null
  onRequestId?: (id: string) => void
  onFinalReceipt?: (result: object) => void
  exchange?: { messages: Message[]; tools: { function: { name: string } }[]; remainingFile?: string }
  toolContext?: ToolContext
}
export type Driver = {
  agentId: string
  run?: (turn: import('../../../contracts.mjs').AgentRun) => Promise<object>
  [capability: string]: unknown
  runNative?: (request: NativeRequest) => Promise<import('../../native.mts').NativeStepResult>
  closeTransport?: () => Promise<void>
  invalidateTransport?: () => void
  displayName?: string
  connection?: { connectionId?: string; configVersion?: string | number; accountKey?: string | null }
  connectionId?: string
  providerId?: string
  modelId?: string
  reasoningEffort?: string
  structuredConversation?: boolean
  acpFiles?: boolean
  acpRelay?: boolean
  prepareDirect?: (key: string) => boolean
  prepareAcp?: (key: string) => boolean | undefined
  capabilities?: object
  explicit?: boolean
  accessMode?: string
  metered?: boolean
  priced?: boolean
  billingRates?: { input: number; output: number; currency: string; source: string }
  health?: { status?: string; remaining?: number | null }
}
export type Pool = {
  members: Driver[]
  name?: string
  configure?: (options: object) => Driver[]
  close?: () => Promise<void> | undefined
  invalidate?: () => void
  refresh?: (force: boolean, active: Driver[]) => unknown
  chatOnly?: () => Driver[]
}

export type AccountBinding = { accountKey: string | null; quota?: object }
export type NativeRequest = Partial<
  Pick<NativeToolRequest, 'quote' | 'exchange' | 'toolContext' | 'onFinalReceipt'>
> & {
  prompt: string
  images?: string[]
  signal: AbortSignal
  orchestrationMcp?: { url: string; token: string; expires: number }
  bindAccount: (account: AccountBinding) => boolean
  onRequestId?: (id: string) => void
  native: {
    output?: ReturnType<typeof import('../../nativeConsole.mts').nativeConsole>
    workspacePath: string
    acpGrant?: import('../../../acpFiles.mts').AcpFileGrant
    onThread: (id: string) => void
    onEvent: (event: object) => void
    threadId?: string
    incremental?: boolean
    assembly?: boolean
  }
  previousAccount?: string | null
}
export type MemberHooks = {
  apply: (input: { disabled: string[]; custom: Driver[]; options: object }) => void
  list: () => Driver[]
  refreshCats: (force?: boolean) => Promise<void>
}
export type RuntimeContext = {
  env: NodeJS.ProcessEnv
  resources?: { accounts?: object[]; direct?: object; allowedKinds?: string[] }
  localAgents: Driver[]
  memberHub?: { consume: (input: object, bindings?: string[]) => boolean; bind: (hooks: MemberHooks) => void }
}
export type PoolFactory = (context: RuntimeContext) => Pool | undefined
