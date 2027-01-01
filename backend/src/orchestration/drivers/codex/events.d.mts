import type { RateLimits } from './limits.mts'
export type Account = { type: string; email?: string }
export type CommandItem = {
  type: string
  commandActions?: { type: string; path?: string }[]
  command?: string
  changes?: { path?: string }[]
  status?: string
  exitCode?: number
}
export type Params = {
  threadId: string
  turnId?: string
  itemId: string
  delta: string
  item?: CommandItem & { text: string; id: string; command: string; phase?: string }
  tokenUsage?: { total?: { inputTokens: number; outputTokens: number; cachedInputTokens?: number } }
  turn?: { status: string; error?: { message: string }; id: string; items?: NonNullable<Params['item']>[] }
}
export type Message = {
  method?: string
  id?: number
  result?: {
    status?: string
    thread?: { id: string }
    account?: Account
    rateLimitsByLimitId?: { codex?: RateLimits }
    rateLimits?: RateLimits
    turn?: { id?: string }
  }
  error?: { message: string }
  params?: Params
}
