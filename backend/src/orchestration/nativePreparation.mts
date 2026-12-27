// Start only after the scheduler has reserved a *specific* authorized call.
// Context assembly can run at the same time. A detached flight makes its own
// reservation inside its executor. No directory crosses a renderer or an IPC
// ticket, and reattaching to a previous native session never prebuilds it.
import path from 'node:path'
import type { JobRecord, RecordedCall } from '../contracts.mjs'
import { hostTools } from './hostTools.mts'
import { sha256 } from './workspace/manifest.mts'
import type { Materialization } from './workspace/materialize.mts'
import { canUseNativePool } from './workspace/nativePool.mts'
import { prepareMemberWorkspace, type WorkspaceGrant } from './workspace/prepared.mts'

function binding(task: JobRecord, call: RecordedCall) {
  const s = task.orchestration
  const node = s.plan?.nodes.find((item) => item.id === call.nodeId)
  const receipt = s.project?.nativeBase
  if (
    !node ||
    !receipt ||
    !['running', 'paused'].includes(s.status) ||
    call.kind !== 'execution' ||
    call.status !== 'running' ||
    call.effectivePermissions.exec !== 'native' ||
    call.planVersion !== s.planVersion ||
    s.nodeStates[call.nodeId]?.currentAttemptId !== call.attemptId
  )
    return
  return sha256(
    JSON.stringify([
      task.id,
      task.workspacePath,
      receipt.id,
      receipt.manifestHash,
      receipt.baselineHash,
      s.planHash,
      s.planVersion,
      node.id,
      node.writeScope,
      call.id,
      call.attemptId,
      call.agentId,
      call.modelId,
      call.connection?.connectionId,
      call.connection?.configVersion,
      call.effectivePermissions.permissionsHash,
      call.startedAt,
    ])
  )
}

export function startNativePreparation(
  home: string,
  task: JobRecord,
  call: RecordedCall,
  signal: AbortSignal,
  current: () => JobRecord | undefined
) {
  if (process.platform !== 'win32' || !canUseNativePool || signal.aborted) return
  const s = task.orchestration
  const permissionsHash = call.effectivePermissions.permissionsHash
  if (
    !s.planHash ||
    typeof permissionsHash !== 'string' ||
    !permissionsHash ||
    s.invocations.some((i) => i.nodeId === call.nodeId && i.native)
  )
    return
  const token = binding(task, call)
  if (!token) return
  const project = task.workspacePath
  const git = hostTools(project).find('git')
  if (!git) return
  const cancel = new AbortController()
  const grant: WorkspaceGrant = {
    taskId: task.id,
    memberId: call.agentId,
    nodeId: call.nodeId,
    callId: call.id,
    attemptId: call.attemptId,
    permissionsHash,
    planHash: s.planHash,
    planVersion: s.planVersion,
    project,
    git,
    store: path.join(home, 'base'),
    workspaces: path.join(home, 'ws'),
    receipt: s.project.nativeBase,
    signal: AbortSignal.any([signal, cancel.signal]),
    authorized() {
      const latest = current()
      const active = latest?.orchestration.invocations.find((i) => i.id === call.id)
      return !!(latest && active && binding(latest, active) === token)
    },
  }
  const ready = prepareMemberWorkspace(grant, 256).then(
    (prepared) => ({ prepared }),
    (error: unknown) => ({ error })
  )
  return {
    async claim(options: Materialization) {
      const result = await ready
      if ('error' in result) throw result.error
      if (!result.prepared) return
      const { project, store, workspaces, receipt, git, taskId, memberId } = options
      return result.prepared.claim({
        ...grant,
        project,
        store,
        workspaces,
        receipt,
        git,
        taskId: taskId ?? '',
        memberId: memberId ?? '',
      })
    },
    async dispose() {
      cancel.abort()
      const result = await ready
      if ('prepared' in result) await result.prepared?.dispose()
    },
  }
}
