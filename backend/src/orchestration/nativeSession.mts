import type {
  JobRecord,
  JobState,
  RecordedCall,
  RuntimeMember,
  StepSpec,
  TerminalEntry,
  TokenCount,
} from '../contracts.mjs'
import { required } from '../required.mts'
import type { AccountBinding, NativeRequest } from './drivers/runtime.mts'
import { operationsFor } from './fileOps.mts'
import { integratedFiles } from './merge.mts'
import type { compileMember } from './pytest.mts'
import { sha256 } from './workspace/manifest.mts'

export type NativeSession = NonNullable<RecordedCall['native']>

export type NativeStep = {
  home: string
  preparation?: ReturnType<typeof import('./nativePreparation.mts').startNativePreparation>
  task: JobRecord
  node: StepSpec
  call: Pick<RecordedCall, 'id' | 'agentId' | 'modelId'>
  agent: RuntimeMember
  request: {
    pythonExecutable?: string
    pythonWheels?: string
    signal: AbortSignal
    assembly?: boolean
    markup?: false | ReturnType<typeof import('./staticContext.mts').markupPacket>
    reopen?: NativeSession
    incremental?: boolean
    prompt: string
    images?: string[]
    onPrompt?: (actual: string, images: number) => void
    onTerminal?: (row: TerminalEntry, workspaceId: string) => unknown
    onRequestId?: (id: string) => void
    quote?: NativeRequest['quote']
    bindAccount?: (account: AccountBinding) => boolean
    providerSession?: () => object | undefined
  }
  record: (
    session: NativeSession,
    event: { kind?: string; usage?: TokenCount; [key: string]: unknown }
  ) => unknown
  mcp?: {
    callTask: (
      binding: JobState['planning']['mcp'],
      taskId: string,
      callId: string,
      signal: AbortSignal,
      index: number
    ) => unknown
  }
  pythonExecutable?: string
  pythonWheels?: string
}

export function dependencies(state: JobState, node: StepSpec) {
  const inputs = Object.create(null),
    seen = new Set()
  function visit(id: string) {
    if (seen.has(id)) return
    seen.add(id)
    const dep = required(
      state.plan.nodes.find((n) => n.id === id),
      'dep'
    )
    dep.dependsOn.forEach(visit)
    Object.assign(inputs, state.outputs[id]?.files)
  }
  node.dependsOn.forEach(visit)
  return state.project?.shared ? integratedFiles(state, seen) : inputs
}

export function restoreOwner(state: JobState, node: StepSpec) {
  const repair = state.repairs?.[(state.nodeStates?.[node.id]?.repairRound ?? 0) - 1]
  const rollback = repair
    ? repair.rollbackRound
      ? repair.nodeIds
      : undefined
    : state.replans?.at(-1)?.rollbackIds
  return rollback?.includes(node.id) && !node.dependsOn.some((d) => rollback.includes(d))
}

export function nativeKey(
  state: JobState,
  node: StepSpec,
  member: {
    agentId: string
    modelId: string
    connection?: { configVersion?: unknown; connectionId?: string; accountKey?: unknown }
  },
  inputs = dependencies(state, node)
) {
  const identity: unknown[] = [
    state.project.nativeBase.id,
    node.id,
    member.agentId,
    member.modelId,
    member.connection?.configVersion,
    node.writeScope,
    inputs,
  ]
  const scope = state.decisions?.findLast((d) => d.kind === 'scope' && d.nodeId === node.id)
  if (scope) identity.push('scope', scope.callId, scope.action)
  const rewind = state.repairs?.findLast((r) => r.rollbackRound && r.nodeIds?.includes(node.id))
  if (rewind) identity.push('rollback', rewind.round)
  if (state.replans?.at(-1)?.rollbackIds?.includes(node.id)) identity.push('restored-plan', state.planVersion)
  if (state.nodeStates?.[node.id]?.repairStage === 'R3_ESCALATED')
    identity.push('recovery', state.planVersion)
  if (state.project.fileOps) identity.push(operationsFor(state, node))
  if (member.connection?.connectionId === 'dsh-direct')
    identity.push(
      member.connection.accountKey,
      state.planVersion,
      ...(state.planning?.mcp ? [state.planning.mcp] : [])
    )
  return sha256(JSON.stringify(identity))
}

type NativeUsage = {
  input: number
  output: number
  cached?: number
  cacheRead?: number
  thinking?: number
  reportedTotal?: number
}

export type NativeFiles = Record<string, string | null>

export type NativeStepResult = {
  status: string
  reason?: string
  summary?: string
  totals?: NativeUsage
  usage?: NativeUsage
  receipt?: string
  billedMicros?: number
  cliExited?: boolean
  history?: {
    role: string
    content: string
    tool_calls?: import('./drivers/shared/completion.mts').ToolCall[]
    tool_call_id?: string
  }[]
  continueTools?: boolean
  draft?: JobState['workspaces'][string] & { files: Record<string, string> }
  nativeFiles?: NativeFiles
  files?: NativeFiles
  checks?: Awaited<ReturnType<typeof compileMember>>
}
