import { writeFile, lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { checkoutManifest, baselineBytes } from './baseline.mts'
import { initializeLocalGit } from './localGit.mts'
import { scanManifest } from './manifest.mts'
import { handle, stageRecord } from './journal.mts'
import { checkName, contains, fail, issuedDirectory, localDirectory, policyVersion } from './policy.mts'

export function relativeName(name: string) {
  for (const part of name.split('/')) {
    if (!part || /^\.git$/i.test(part)) fail('INVALID_NAME', '无效基线路径。')
    checkName(part)
  }
  return name
}

export function workspacePolicy(
  { policy }: { policy: Awaited<ReturnType<typeof scanManifest>>['policy'] },
  root: string
) {
  if (policy.version !== policyVersion) fail('POLICY_MISMATCH', '当前版本不支持此基线策略。')
  return {
    includeOutputs: policy.includeOutputs,
    protectedPaths: policy.protectedRelative.map((name: string) => path.join(root, relativeName(name))),
  }
}

export async function checkRoots(project: string, store: string, workspaces: string) {
  const roots = await Promise.all([project, store, workspaces].map(localDirectory))
  if (roots.some((a, i) => roots.some((b, j) => i !== j && contains(a, b))))
    fail('WORKSPACE_OVERLAP', '原项目、基线存储和成员目录必须互相独立。')
  // A Git-less fallback must not discover a parent repository.
  const ancestors: string[] = []
  for (let dir = roots[2]; ; dir = path.dirname(dir)) {
    ancestors.push(path.join(dir, '.git'))
    if (dir === path.dirname(dir)) break
  }
  for (let i = 0; i < ancestors.length; i += 16)
    await Promise.all(
      ancestors.slice(i, i + 16).map(async (file) => {
        const metadata = await lstat(file).catch((error) => {
          if (error.code !== 'ENOENT') throw error
        })
        if (metadata) fail('WORKSPACE_IN_REPO', '成员目录不能嵌套在其他仓库内。')
      })
    )
  return roots
}

// The host supplies private, existing roots. Only publish the returned handle after verification.
export async function createMemberWorkspace(options: Materialization) {
  return materialize(options, null)
}

export type Materialization = {
  project: string
  store: string
  workspaces: string
  receipt: { id: string; baselineHash: string; manifestHash: string }
  git?: string | null
  signal?: AbortSignal
  taskId?: string | null
  memberId?: string | null
}

export function materialize(
  options: Materialization,
  previous:
    | (Pick<Parameters<typeof handle>[0], 'id' | 'revision' | 'original' | 'pool' | 'taskId' | 'memberId'> & {
        source: string
      })
    | null,
  preview: true
): Promise<{ cwd: string; preview: true; dispose(): Promise<void> }>

export function materialize(
  options: Materialization,
  previous:
    | (Pick<Parameters<typeof handle>[0], 'id' | 'revision' | 'original' | 'pool' | 'taskId' | 'memberId'> & {
        source: string
      })
    | null,
  preview?: false
): Promise<ReturnType<typeof handle>>

export async function materialize(
  { project, store, workspaces, receipt, git, signal, taskId = null, memberId = null }: Materialization,
  previous:
    | (Pick<Parameters<typeof handle>[0], 'id' | 'revision' | 'original' | 'pool' | 'taskId' | 'memberId'> & {
        source: string
      })
    | null,
  preview = false
) {
  signal?.throwIfAborted()
  const [source, base, pool] = await checkRoots(project, store, workspaces)
  const { baseline, checkedNames } = await checkoutManifest(base, receipt, signal)
  if (!checkedNames) Object.keys(baseline.files).forEach(relativeName)
  const root = await mkdtemp(path.join(pool, preview ? 'view-' : 'w-'))
  const { inode, stillOwned, assertOwned } = await issuedDirectory(pool, root)
  let ready = false
  let pending: Awaited<ReturnType<typeof stageRecord>> | undefined
  const folder = path.basename(root)
  const createdAt = new Date().toISOString()
  function describe(baseCommit: string | null) {
    return {
      ...(previous ?? { id: folder, source, pool, taskId, memberId, original: receipt }),
      folder,
      baseCommit,
      mode: baseCommit ? 'local-git' : 'manifest',
      revision: previous ? previous.revision + 1 : 0,
      checkpoint: receipt,
      action: previous ? 'restore' : 'create',
      createdAt,
      inode,
    }
  }
  try {
    const options = workspacePolicy(baseline, root)
    let alreadyVerified = false
    // A Git receipt already identifies the only acceptable base commit.
    // Overlap the durable write with checkout, and await both even on abort.
    const expected = !preview && git !== null ? baseline.gitPool?.commit : undefined
    const [checkout, journal] = await Promise.allSettled([
      initializeLocalGit(root, base, baseline, {
        git,
        signal,
        verified: () => {
          alreadyVerified = true
        },
      }),
      expected ? stageRecord(base, describe(expected), signal) : undefined,
    ] as const)
    if (journal.status === 'fulfilled') pending = journal.value
    if (checkout.status === 'rejected') throw checkout.reason
    if (journal.status === 'rejected') throw journal.reason
    const baseCommit = checkout.value
    if (expected && baseCommit && expected !== baseCommit)
      fail('MATERIALIZATION_MISMATCH', '初始版本不一致。')
    if (!baseCommit && pending) {
      // Git is unavailable. A manifest-only fallback needs its own record.
      await pending.discard()
      pending = undefined
    }
    if (!baseCommit)
      for (const [name, entry] of Object.entries(baseline.files)) {
        signal?.throwIfAborted()
        const dest = path.join(root, relativeName(name))
        await mkdir(path.dirname(dest), { recursive: true })
        const data = await baselineBytes(base, baseline, name, signal)
        await writeFile(dest, data, { flag: 'wx', mode: entry.executable ? 0o700 : 0o600, signal })
      }
    const { baselineHash } = baseline
    if (!alreadyVerified) {
      const actual = await scanManifest(root, { ...options, signal, parallelRead: true })
      if (actual.baselineHash !== baselineHash || actual.excluded.some((e) => e.path !== '.git'))
        fail('MATERIALIZATION_MISMATCH', '工作区文件与基线不一致。')
    }
    signal?.throwIfAborted()
    await assertOwned()
    if (preview) {
      // Only remove the exact temporary directory created by this invocation.
      // Never follow a substituted directory or a replaced pool.
      ready = true
      return {
        cwd: root,
        preview: true,
        async dispose() {
          try {
            if (!(await stillOwned())) return
            await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
          } catch {} // A locked preview may be retained. Never touch the original.
        },
      }
    }
    const record = describe(baseCommit)
    pending ??= await stageRecord(base, record, signal)
    await pending.commit(record, assertOwned)
    ready = true
    return handle(record)
  } finally {
    await pending?.discard()
    if (!ready && (await stillOwned()))
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
  }
}
