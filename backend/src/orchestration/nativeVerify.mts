import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { JobRecord } from '../contracts.mjs'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { required } from '../required.mts'
import { changeReview } from './exploration.mts'
import { writeTargets } from './incremental.mts'
import type { dependencies, NativeSession, NativeStep } from './nativeSession.mts'
import { baselineManifest, captureBaseline, loadBaseline } from './workspace/baseline.mts'
import type { saveCheckpoint } from './workspace/checkpoint.mts'
import { sha256 } from './workspace/manifest.mts'
import { workspacePolicy } from './workspace/materialize.mts'
import { scanWorkspace } from './workspace/nativePool.mts'
import { contains, fail, localDirectory } from './workspace/policy.mts'

export const roots = (home: string, project: string) => ({
  project,
  store: path.join(home, 'base'),
  workspaces: path.join(home, 'ws'),
})

export async function authorizeNative(
  home: string,
  task: {
    workspacePath: string
    orchestration: { project: { nativeBase?: Parameters<typeof loadBaseline>[1] } }
  },
  sources: { baseline: Record<string, string | null> },
  fileOptions?: { includeOutputs?: string[]; protectedPaths?: string[] }
) {
  const project = await localDirectory(task.workspacePath)
  const parent = await localDirectory(path.dirname(home))
  home = path.join(parent, path.basename(home))
  if (contains(project, home) || contains(home, project))
    fail('WORKSPACE_OVERLAP', '请将项目和 Neko 私有目录分开。')
  const { store, workspaces } = roots(home, project)
  await mkdir(store, { recursive: true, mode: 0o700 })
  await mkdir(workspaces, { recursive: true, mode: 0o700 })
  const previous = task.orchestration.project.nativeBase
  const unchanged =
    previous && (await scanWorkspace(project, fileOptions)).baselineHash === previous.baselineHash
  const receipt = unchanged
    ? previous
    : required(await captureBaseline(project, store, fileOptions), 'baseline')
  const baseline = await loadBaseline(store, receipt)
  for (const [name, hash] of Object.entries(sources.baseline)) {
    if ((baseline.files[name]?.sha256 ?? null) !== hash)
      fail('WORKSPACE_CHANGED', '计划文件已变化或被安全规则排除。')
  }
  return receipt
}

export async function verifyNativeProject(
  home: string,
  task: JobRecord,
  stage: 'checkpoint' | 'writeback' = task.orchestration.status === 'awaiting_merge_approval'
    ? 'writeback'
    : 'checkpoint'
) {
  const receipt = task.orchestration.project.nativeBase
  if (!receipt) return
  const { store, project } = roots(home, task.workspacePath)
  if (stage === 'writeback') {
    const base = await baselineManifest(store, receipt)
    const policy = workspacePolicy(base, project)
    for (const { file } of writeTargets(task.orchestration)) {
      await validateWorkspaceFile(project, file, policy)
      if (
        (base.files[file]?.sha256 ?? null) !== task.orchestration.project.baseline[file] ||
        policy.protectedPaths.some((p) => contains(p, path.join(project, file)))
      )
        fail('BASELINE_CORRUPT', '写入范围与已授权的原生基线不符。')
    }
    return
  }
  const base = await loadBaseline(store, receipt)
  const current = await scanWorkspace(project, workspacePolicy(base, project))
  if (current.baselineHash !== base.baselineHash) fail('WORKSPACE_CHANGED', '原项目有外部改动，请重新核对。')
}

function checkpointViolations(
  changes: Awaited<ReturnType<typeof saveCheckpoint>>['changes'],
  scope: string[],
  inputs: ReturnType<typeof dependencies>
) {
  return changes.filter(
    (c) =>
      !scope.includes(c.path) &&
      !(
        Object.hasOwn(inputs, c.path) &&
        (inputs[c.path] === null ? c.type === 'deleted' : c.after?.sha256 === sha256(inputs[c.path]))
      )
  )
}

export function checkpointAllowed(
  saved: Awaited<ReturnType<typeof saveCheckpoint>>,
  node: NativeStep['node'],
  inputs: ReturnType<typeof dependencies>,
  session: NativeSession,
  excluded: string[],
  record: NativeStep['record']
) {
  const extra = checkpointViolations(saved.changes, node.writeScope, inputs)
  if (extra.length) {
    session.scopeReview = changeReview(extra, node.writeScope, excluded).slice(0, 128)
    session.outsideCount = extra.length
  }
  record(session, {
    kind: 'checkpoint',
    status: extra.length ? 'failed' : 'completed',
    count: saved.changes.length,
  })

  return extra.length === 0
}
