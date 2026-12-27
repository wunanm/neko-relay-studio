type CheckpointOptions = {
  project: string
  store: string
  workspaces: string
  id: string
  revision: number
  signal?: AbortSignal
  targetRevision?: number
  git?: string | null
  onProgress?: NonNullable<Parameters<typeof captureBaseline>[2]>['onProgress']
}
import { required } from '../../required.mts'
import type { JobRecord } from '../../contracts.mjs'
import { errorInfo } from '../../errorInfo.mts'
import { lstat, rm } from 'node:fs/promises'
import path from 'node:path'
import { captureBaseline, loadBaseline } from './baseline.mts'
import { handle, journalIds, publish, readRecord, stale } from './journal.mts'
import { diffManifest } from './manifest.mts'
import { scanWorkspace } from './nativePool.mts'
import { checkRoots, materialize, workspacePolicy } from './materialize.mts'
import { fail, localDirectory } from './policy.mts'

async function context({ project, store, workspaces, id, revision, signal }: CheckpointOptions) {
  signal?.throwIfAborted()
  const [source, base, pool] = await checkRoots(project, store, workspaces)
  const record = await readRecord(base, id)
  if (!record || record.source !== source || record.pool !== pool)
    fail('WORKSPACE_MISMATCH', '工作区与项目或存储目录不匹配。')
  if (revision !== record.revision) stale()
  return { base, record, workspace: handle(record) }
}

export async function listMemberWorkspaces({
  project,
  store,
  workspaces,
}: Pick<CheckpointOptions, 'project' | 'store' | 'workspaces'>) {
  const [source, base, pool] = await checkRoots(project, store, workspaces)
  const results = []
  for (const id of await journalIds(base)) {
    try {
      const record = await readRecord(base, id)
      if (record?.source === source && record.pool === pool) results.push(handle(record))
    } catch (error) {
      // A damaged journal must not hide other members from the recovery UI.
      results.push({ id, error: errorInfo(error).code ?? 'JOURNAL_CORRUPT' })
    }
  }
  return results
}

export async function listCheckpoints(options: CheckpointOptions) {
  const { base, record } = await context(options)
  const history = []
  for (let revision = record.revision; revision >= 0; revision--) {
    options.signal?.throwIfAborted()
    try {
      const entry = await readRecord(base, record.id, revision)
      if (!entry || entry.original.id !== record.original.id) fail('JOURNAL_CORRUPT', '基线不匹配。')
      history.push({
        revision,
        action: entry.action,
        createdAt: entry.createdAt,
        checkpointId: entry.checkpoint.id,
        baselineHash: entry.checkpoint.baselineHash,
      })
    } catch (error) {
      history.push({ revision, error: errorInfo(error).code ?? 'JOURNAL_CORRUPT' })
    }
  }
  return history
}

async function exists({ workspace, record }: { workspace: { root: string }; record: { inode: string } }) {
  const info = await lstat(workspace.root, { bigint: true }).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return false
  if (!info.isDirectory() || String(info.ino) !== record.inode)
    fail('WORKSPACE_REPLACED', '成员目录已被替换，不能自动接管。')
  return true
}

async function inspect(ctx: Awaited<ReturnType<typeof context>>, options: CheckpointOptions, save: boolean) {
  const { base, record, workspace } = ctx
  const { signal, onProgress } = options
  if (!(await exists(ctx))) fail('WORKSPACE_MISSING', '成员目录缺失，请从检查点恢复。')
  const original = await loadBaseline(base, record.original, { signal })
  const previous =
    record.checkpoint.id === original.id ? original : await loadBaseline(base, record.checkpoint, { signal })
  const policy = workspacePolicy(original, workspace.root)
  const receipt = save
    ? await captureBaseline(workspace.root, base, {
        ...policy,
        parentId: previous.id,
        // Derive the format from the host journal and original receipt only.
        // The new pack is rebuilt from permitted bytes, never the member's Git.
        compactCheckpoint: record.mode === 'local-git' && original.gitPool?.storage === 'compact-v1',
        signal,
        onProgress,
      })
    : null
  let published = false
  try {
    const current = save
      ? await loadBaseline(base, required(receipt, '工作区快照'), { signal })
      : await scanWorkspace(workspace.root, { ...policy, signal })
    const changes = diffManifest(original, current)
    const sinceCheckpoint = diffManifest(previous, current)
    if (!(await exists(ctx))) fail('WORKSPACE_MISSING', '成员目录在扫描期间消失。')
    const result = { workspace, changes, sinceCheckpoint, excluded: current.excluded }
    if (!save) return result
    const next = {
      ...record,
      revision: record.revision + 1,
      checkpoint: receipt,
      action: 'save',
      createdAt: new Date().toISOString(),
    }
    await publish(base, next, signal)
    published = true
    return { ...result, workspace: handle(next), receipt: required(receipt, '工作区快照') }
  } finally {
    // Only this call owns the newly minted snapshot until publication.
    if (receipt && !published)
      await rm(path.join(base, receipt.id), { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function collectChanges(options: CheckpointOptions) {
  return inspect(await context(options), options, false)
}

// Use the registered B0 receipt, never a caller-supplied project hash.
export async function reviewMember(options: CheckpointOptions) {
  const ctx = await context(options)
  const result = await inspect(ctx, options, false)
  return { ...result, original: ctx.record.original }
}

export async function saveCheckpoint(options: CheckpointOptions) {
  const saved = await inspect(await context(options), options, true)
  if (!('receipt' in saved)) fail('JOURNAL_CORRUPT', '检查点缺少存储回执。')
  return saved
}

// A directory target is a task-bound invocation, never a renderer path. While
// work can resume, inspect a copy of the immutable checkpoint only.
export async function terminalTarget(home: string, task: JobRecord, callId: string) {
  const state = task.orchestration
  const c = state.invocations.find((c) => c.id === callId)
  const n = c?.native
  const reject = () => fail('WORKSPACE_MISMATCH', '成员检查点不可用，请刷新任务。')
  if (
    !n?.checkpointId ||
    !Number.isSafeInteger(n.revision) ||
    n.revision < 1 ||
    !['succeeded', 'failed'].includes(required(c, 'c').status) ||
    required(c, 'c').taskId !== task.id
  )
    return reject()
  const options = {
    project: task.workspacePath,
    store: path.join(home, 'base'),
    workspaces: path.join(home, 'ws'),
  }
  const [source, base, pool] = await checkRoots(options.project, options.store, options.workspaces)
  const rec = await readRecord(base, n.id, n.revision)
  if (
    rec?.action !== 'save' ||
    rec.pool !== pool ||
    rec.source !== source ||
    rec.taskId !== task.id ||
    rec.memberId !== required(c, 'c').agentId ||
    rec.checkpoint.id !== n.checkpointId ||
    rec.original.id !== state.project?.nativeBase?.id
  )
    return reject()
  const last = await readRecord(base, n.id)
  if (
    state.status === 'completed' &&
    last?.revision === n.revision &&
    last.folder === rec.folder &&
    !state.invocations.some((v) => ['unknown', 'pending', 'running', 'cancel_requested'].includes(v.status))
  ) {
    const w = handle(rec)
    if (await exists({ workspace: w, record: rec })) {
      if ((await localDirectory(w.root)) !== w.root) return reject()
      return { cwd: w.root, preview: false }
    }
  }
  return materialize({ ...options, receipt: rec.checkpoint }, null, true)
}

// Explicit restore always forks the files, keeping even an uncheckpointed old tree intact.
export async function restoreCheckpoint(options: CheckpointOptions) {
  const { base, record } = await context(options)
  const target = options.targetRevision ?? record.revision
  if (!Number.isSafeInteger(target) || target < 0 || target > record.revision)
    fail('INVALID_REVISION', '无效检查点版本。')
  const saved = await readRecord(base, record.id, target)
  if (
    !saved ||
    saved.original.id !== record.original.id ||
    saved.source !== record.source ||
    saved.pool !== record.pool
  )
    fail('WORKSPACE_MISMATCH', '检查点归属不一致。')
  await loadBaseline(base, record.original, { signal: options.signal })
  return materialize({ ...options, receipt: saved.checkpoint }, record)
}

// Startup prefers newer on-disk work. Missing directories alone trigger a rebuild.
export async function resumeMemberWorkspace(options: CheckpointOptions) {
  const ctx = await context(options)
  if (await exists(ctx)) return { ...(await inspect(ctx, options, false)), recovered: 'attached' }
  const workspace = await restoreCheckpoint({ ...options, targetRevision: ctx.record.revision })
  return { ...(await collectChanges({ ...options, revision: workspace.revision })), recovered: 'rebuilt' }
}
