import type { AgentRun } from '../../../contracts.mjs'
import type { NativeRequest } from '../shared/driver.mjs'
import type { RateLimits } from './limits.mts'

type TurnOptions = Parameters<typeof codexStream>[0]
type Check = NonNullable<TurnOptions['beforeTurn']>

import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { errorInfo } from '../../../errorInfo.mts'
import { relayTool } from '../relayTool.mts'
import { patchSchema, reviewSchema } from '../shared/outputSchemas.mts'
import { CODEX_MODEL } from './cli.mts'
import { codexLimits, remainingPercent, windowsFor } from './limits.mts'
import { codexStream } from './stream.mts'

// codexStream returns null only before turn/start. The account callback
// can persist a dispatch marker, so never repeat a handshake once entered.
export type RetryDelay = (
  ms: number,
  value: undefined,
  options: { signal?: AbortSignal }
) => Promise<void> | void

export async function openTurn(
  options: TurnOptions & { beforeTurn: Check },
  stream = codexStream,
  sleep: RetryDelay = wait
) {
  let checked = false
  const request = {
    ...options,
    beforeTurn(...args: Parameters<Check>) {
      checked = true
      return options.beforeTurn(...args)
    },
  }
  const { signal } = options
  signal?.throwIfAborted()
  const first = await stream(request)
  if (first !== null || checked) return first
  signal?.throwIfAborted()
  await sleep(800, undefined, { signal })
  signal?.throwIfAborted()
  return stream(request)
}

// Retry only thread/resume conflicts raised before turn/start. Never fork or steal a writer.

export async function resumeWhenFree<T>(
  run: () => T,
  native: { threadId?: string; onEvent: (arg1: { kind: string; status: string }) => void },
  signal: AbortSignal,
  sleep: RetryDelay = wait
) {
  const delays = [500, 1500, 4000, 8000]
  for (let i = 0; ; i++) {
    signal?.throwIfAborted()
    try {
      return await run()
    } catch (error) {
      if (errorInfo(error).code !== 'NATIVE_SESSION_BUSY' || !native.threadId || i === delays.length)
        throw error
      native.onEvent({ kind: 'resume', status: 'running' })
      await sleep(delays[i], undefined, { signal })
    }
  }
}

export function subscription(account?: Parameters<Check>[0], limits?: RateLimits) {
  if (account?.type !== 'chatgpt' || !account.email) return { reason: 'CHATGPT_LOGIN_REQUIRED' }
  const windows = windowsFor(limits)
  const remaining = remainingPercent(windows)
  if (remaining == null) return { reason: 'UNKNOWN_RESOURCE_BLOCKED' }
  if (remaining <= 0) return { reason: 'QUOTA_EXHAUSTED' }
  const accountKey = createHash('sha256')
    .update(`codex:${account.email.toLowerCase()}`)
    .digest('hex')
    .slice(0, 24)
  return { accountKey, quota: { windows, remaining, checkedAt: new Date().toISOString() } }
}

// Reuse the CLI login without passing credentials or project files to the model.
function interrupted(value: unknown) {
  const error = errorInfo(value)
  return {
    status: 'unknown',
    ...(error?.code === 'CLI_INTERRUPTED' &&
      'cliExited' in error &&
      error.cliExited === true && { reason: 'CLI_INTERRUPTED', cliExited: true }),
  }
}

export function codexAgent(
  { model = CODEX_MODEL, effort }: { model?: string; effort?: string } = {},
  conversations?: ReturnType<typeof import('./conversationPool.mts').codexConversations>
) {
  return {
    agentId: 'codex',
    displayName: 'Codex',
    providerId: 'openai',
    modelId: model,
    reasoningEffort: effort,
    connectionId: 'codex-cli',
    accessMode: 'cli_session',
    connection: {
      connectionId: 'codex-cli',
      configVersion: effort ? `${model}/${effort}` : model,
      accountKey: null,
    },
    health: { status: 'available' },
    capabilities: {
      tags: ['text'],
      inputTypes: ['text', 'image'],
      tools: [],
      skills: [],
      cancelMode: 'best_effort',
    },
    structuredReview: true,
    structuredPlan: true,
    structuredConversation: !!conversations,
    async runNative({
      prompt,
      images,
      signal,
      orchestrationMcp,
      bindAccount,
      onRequestId,
      native,
      previousAccount,
    }: NativeRequest) {
      let catalogDir: string | undefined
      let authorized = false,
        reason = 'CODEX_NOT_READY'
      try {
        if (native.assembly) catalogDir = await mkdtemp(path.join(tmpdir(), 'neko-schema-'))
        const result = await resumeWhenFree(
          () =>
            openTurn({
              workspacePath: native.workspacePath,
              handoffPrompt: prompt,
              model,
              images,
              signal,
              orchestrationMcp,
              onRequestId,
              native,
              textOnly: !!native.assembly,
              catalogDir,
              outputSchema: native.incremental
                ? patchSchema
                : native.assembly
                  ? {
                      type: 'object',
                      properties: { code: { type: 'string' } },
                      required: ['code'],
                      additionalProperties: false,
                    }
                  : undefined,
              reasoningEffort: effort ?? 'low',
              onDelta() {},
              beforeTurn(account, limits) {
                const info = subscription(account, limits)
                reason = info.reason ?? 'CONNECTION_CHANGED'
                authorized =
                  !!info.accountKey &&
                  (!previousAccount || previousAccount === info.accountKey) &&
                  bindAccount(info)
                return authorized
              },
            }),
          native,
          signal
        )
        if (!result) return { status: 'not_started', reason }
        return {
          status: 'succeeded',
          summary: result.rawResponse,
          usage: result.usage,
          totals: result.totals,
          receipt: result.turnId,
        }
      } catch (error) {
        if (!authorized && errorInfo(error).code === 'NATIVE_SESSION_BUSY') reason = 'NATIVE_SESSION_BUSY'
        return authorized ? interrupted(error) : { status: 'not_started', reason }
      } finally {
        if (catalogDir) await rm(catalogDir, { recursive: true, force: true }).catch(() => {})
      }
    },
    async preparePlanning(recheck = false) {
      const { windows } = await codexLimits(0, recheck ? 24000 : 8000)
      const remaining = remainingPercent(windows)
      const reason = remaining == null ? 'CODEX_NOT_READY' : remaining <= 0 ? 'QUOTA_EXHAUSTED' : undefined
      return {
        status: reason ? 'unavailable' : 'available',
        reason,
        remaining,
        checkedAt: new Date().toISOString(),
      }
    },
    async run({
      prompt,
      images,
      signal,
      reasoningEffort = undefined,
      orchestrationMcp = undefined,
      bindAccount,
      kind,
      outputSchema,
      onRequestId = undefined,
      conversationScope = undefined,
      tools = undefined,
      onDelta,
    }: AgentRun) {
      let workspacePath: string | undefined,
        lease: Awaited<ReturnType<NonNullable<typeof conversations>['acquire']>> | undefined,
        authorized = false,
        reason = 'CODEX_NOT_READY'
      try {
        // The host's inert relay decision uses turn/start.outputSchema, never an
        // executable tool. Do not accept lookalike schemas or additional tools.
        const structuredRelay =
          Array.isArray(tools) &&
          tools.length === 1 &&
          tools[0] === relayTool &&
          outputSchema === relayTool.function.parameters
        const plain = !outputSchema && (!tools || (Array.isArray(tools) && tools.length === 0))
        if (
          kind === 'consultation' &&
          conversationScope &&
          !images?.length &&
          !orchestrationMcp &&
          (plain || structuredRelay)
        ) {
          lease = await conversations?.acquire(conversationScope, model)
        }
        workspacePath = lease?.slot.workspacePath ?? (await mkdtemp(path.join(tmpdir(), 'neko-codex-')))
        const result = await openTurn({
          workspacePath,
          conversation: lease?.slot,
          handoffPrompt: prompt,
          model,
          images,
          reasoningEffort: reasoningEffort ?? effort ?? (kind === 'execution' ? 'low' : 'medium'),
          outputSchema: kind === 'review' ? reviewSchema : outputSchema,
          textOnly: true,
          signal: lease
            ? signal
              ? AbortSignal.any([signal, lease.slot.signal])
              : lease.slot.signal
            : signal,
          orchestrationMcp,
          onRequestId,
          onDelta: structuredRelay ? undefined : onDelta,
          beforeTurn(account, limits) {
            const info = subscription(account, limits)
            reason = info.reason ?? 'EXECUTION_INTERRUPTED'
            if (info.accountKey && lease && !lease.slot.accepts(info.accountKey)) {
              reason = 'CONNECTION_CHANGED'
              return false
            }
            authorized = !!info.accountKey && bindAccount(info)
            return authorized
          },
        })
        if (!result) return { status: 'not_started', reason }
        return {
          status: 'succeeded',
          summary: result.rawResponse,
          usage: result.usage,
          receipt: result.turnId,
        }
      } catch (error) {
        return authorized ? interrupted(error) : { status: 'not_started', reason }
      } finally {
        if (lease) await lease.release()
        else if (workspacePath) await rm(workspacePath, { recursive: true, force: true }).catch(() => {})
      }
    },
  }
}
