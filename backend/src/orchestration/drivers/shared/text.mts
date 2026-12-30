import type { AgentRun } from '../../../contracts.mjs'
import { type CompletionInvoker, CompletionLimitError, CompletionResponseError } from './completion.mts'
import { CompletionTrace } from './completionTrace.mts'
import type { NativeToolRequest } from './driver.mjs'

type TextOutcome = Pick<
  Awaited<ReturnType<CompletionInvoker>>,
  'receipt' | 'usage' | 'toolCalls' | 'billedMicros'
> & {
  status: 'succeeded' | 'failed' | 'unknown'
  summary?: string
  reason?: string
  completion?: CompletionTrace
}

export type NativeTurn = (
  invoke: CompletionInvoker,
  request: NativeToolRequest
) => Promise<import('../../native.mts').NativeStepResult>
// The host selects endpoints and credentials. Tasks can only name a registered agent.
export function textAgent({
  vision = false,
  supportsEffort = false,
  nativeTurn = undefined,
  agentId,
  providerId,
  modelId,
  displayName,
  connection,
  invoke,
  current = undefined,
  metered,
}: {
  vision?: boolean
  supportsEffort?: boolean
  nativeTurn?: NativeTurn
  agentId: string
  providerId: string
  modelId: string
  displayName: string
  connection: { connectionId: string; configVersion?: string | number; accountKey?: string | null }
  invoke: CompletionInvoker
  current?: () => boolean
  metered: boolean
}) {
  return {
    agentId,
    providerId,
    modelId,
    displayName,
    connection,
    connectionId: connection.connectionId,
    metered,
    current,
    health: { status: 'available' },
    ...(nativeTurn && {
      functionCalling: true,
      runNative: (request: Parameters<NativeTurn>[1]) => nativeTurn(invoke, request),
    }),
    capabilities: {
      tags: ['text'],
      inputTypes: vision ? ['text', 'image'] : ['text'],
      tools: [],
      skills: [],
      streaming: false,
      cancelMode: 'best_effort',
    },
    async run({
      prompt,
      kind,
      outputSchema,
      tools = undefined,
      images = [],
      signal,
      reasoningEffort = undefined,
      quote,
      maxOutputTokens,
      onRequestId = undefined,
      onFinalReceipt = undefined,
    }: AgentRun): Promise<TextOutcome> {
      const trace = kind === 'consultation' ? new CompletionTrace() : undefined
      const evidence = trace ? { completion: trace } : {}
      try {
        const { rawResponse, usage, receipt, billedMicros, truncated, toolCalls } = await invoke({
          ...(tools && { tools }),
          handoffPrompt: prompt,
          ...(outputSchema && { outputSchema }),
          ...(trace && { trace }),
          ...(supportsEffort && reasoningEffort && { reasoningEffort }),
          ...(vision && images?.length && { images }),
          signal,
          maxOutputTokens:
            maxOutputTokens === undefined
              ? quote?.outputLimit
              : Math.min(maxOutputTokens, quote?.outputLimit ?? Infinity),
          onRequestId,
          onFinalReceipt,
        })
        if (tools && !truncated && toolCalls?.length)
          return {
            ...evidence,
            status: 'succeeded',
            toolCalls,
            summary: rawResponse ?? '',
            usage,
            receipt,
            billedMicros,
          }
        const valid =
          !truncated && typeof rawResponse === 'string' && rawResponse.trim() && rawResponse.length <= 2000000
        if (!valid) trace?.fail('invalid_output')
        return {
          ...evidence,
          status: valid ? 'succeeded' : 'failed',
          summary: valid ? rawResponse : undefined,
          usage,
          receipt,
          billedMicros,
          reason: truncated ? 'OUTPUT_LIMIT' : valid ? undefined : 'INVALID_MODEL_OUTPUT',
        }
      } catch (error) {
        // An external cap is not a quoted OUTPUT_LIMIT that the engine can raise on retry.
        if (error instanceof CompletionLimitError)
          return {
            status: 'failed',
            reason: 'PROVIDER_OUTPUT_LIMIT',
            ...evidence,
            usage: error.usage,
            receipt: error.receipt,
          }
        // A disconnect does not establish that the upstream execution stopped.
        return {
          ...evidence,
          status: 'unknown',
          reason: 'EXTERNAL_OUTCOME_UNKNOWN',
          ...(error instanceof CompletionResponseError && { usage: error.usage, receipt: error.receipt }),
        }
      }
    },
  }
}
