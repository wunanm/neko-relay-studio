// A reservation for a single authorized invocation. It never goes into a
// task body, a global checkout cache, or a member's Git configuration.
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { baselineManifest, regularBytes } from './baseline.mts'
import type { GitPool } from './gitPool.mts'
import { localGitConfig, privateGit } from './gitSandbox.mts'
import { guardCheckout } from './guardCheckout.mts'
import { handle, stageRecord } from './journal.mts'
import { initializeLocalGit } from './localGit.mts'
import { sha256, type TreeFile } from './manifest.mts'
import { checkRoots, type Materialization, relativeName, workspacePolicy } from './materialize.mts'
import { canUseNativePool, checkoutPlan } from './nativePool.mts'
import { verifyPackDigests } from './packedBytes.mts'
import { fail, issuedDirectory } from './policy.mts'

export type WorkspaceGrant = Materialization & {
  taskId: string
  memberId: string
  nodeId: string
  callId: string
  attemptId: string
  planVersion: number
  planHash: string
  permissionsHash: string
  signal: AbortSignal
  authorized: () => boolean
}

const lifetimeMs = 30000
const invalid = () => fail('PREPARED_REVOKED', '工作区授权已失效，请重新核对任务。')

function key(g: WorkspaceGrant) {
  const fields = [
    g.project,
    g.store,
    g.workspaces,
    g.taskId,
    g.memberId,
    g.nodeId,
    g.callId,
    g.attemptId,
    g.planHash,
    g.permissionsHash,
    g.receipt.id,
    g.receipt.manifestHash,
    g.receipt.baselineHash,
  ]
  if (!Number.isSafeInteger(g.planVersion) || fields.some((v) => typeof v !== 'string' || !v)) invalid()
  return JSON.stringify([fields, g.planVersion, g.git])
}

async function identities(roots: string[]) {
  return Promise.all(
    roots.map(async (dir) => {
      const stat = await lstat(dir, { bigint: true })
      if (!stat.isDirectory() || !stat.ino) invalid()
      return `${stat.dev}-${stat.ino}`
    })
  )
}

async function inventory(
  root: string,
  git: string,
  pool: GitPool,
  files: Record<string, TreeFile>,
  signal: AbortSignal
) {
  const line = (name: string, size: number, hash: string) => `${size}\t${hash}\t${name}`
  const list = Object.entries(files).map(([name, f]) => line(name, f.size, f.sha256))
  const config = localGitConfig(false)
  const text = (name: string, data: string) => line(name, Buffer.byteLength(data), sha256(data))
  list.push(
    text('.git/config', config.config),
    text('.git/info/attributes', config.attributes),
    text('.git/HEAD', `${pool.commit}\n`)
  )
  // Do not trust the temporary tree to tell us which files were authorized.
  // Check the Git index against the host's immutable tree before binding its
  // exact bytes. A later replacement or even an extra stream revokes it.
  const command = privateGit(git, signal)
  const result = await command(root, ['-c', 'core.fsmonitor=false', 'write-tree'])
  if (result.toString().trim() !== pool.tree) invalid()
  const pack = `.git/objects/pack/pack-${pool.pack}`
  for (const [name, expected] of [
    [`${pack}.pack`, pool.packSha256],
    [`${pack}.idx`, pool.indexSha256],
    ['.git/index', null],
  ] as const) {
    const data = await regularBytes(path.join(root, name), 16 * 1024 * 1024)
    const hash = sha256(data)
    if (expected && hash !== expected) invalid()
    list.push(line(name, data.length, hash))
  }
  return list
}

type Guard = Awaited<ReturnType<typeof guardCheckout>>
type Owned = Awaited<ReturnType<typeof issuedDirectory>>
type Member = ReturnType<typeof handle>
export type PreparedMember = {
  claim: (current: WorkspaceGrant) => Promise<Member>
  dispose: () => Promise<void>
}

// Unsupported platforms, old snapshots and oversized jobs stay on the
// normal, separately verified cold path. A verification error never falls
// through to that path and cannot launch a driver.
export async function prepareMemberWorkspace(
  grant: WorkspaceGrant,
  minimumFiles = 1
): Promise<PreparedMember | undefined> {
  if (process.platform !== 'win32' || !canUseNativePool || grant.git === null) return
  const token = key(grant)
  const { taskId, memberId, git = 'git', signal, authorized } = grant
  const receipt = {
    id: grant.receipt.id,
    manifestHash: grant.receipt.manifestHash,
    baselineHash: grant.receipt.baselineHash,
  }
  const check = (current = grant) => {
    signal.throwIfAborted()
    if (
      token !== key(grant) ||
      token !== key(current) ||
      signal !== current.signal ||
      !authorized() ||
      (current.authorized !== authorized && !current.authorized())
    )
      invalid()
    signal.throwIfAborted()
  }
  check()
  const roots = await checkRoots(grant.project, grant.store, grant.workspaces)
  const [, base, pool] = roots
  const [initial, baseline] = await Promise.all([
    identities(roots),
    baselineManifest(base, receipt, { signal }),
  ])
  const objects = baseline.gitPool
  const names = Object.keys(baseline.files)
  if (
    !objects?.blobs ||
    objects.storage !== 'compact-v1' ||
    !names.length ||
    names.length < minimumFiles ||
    names.length > 8192 ||
    names.some((name) => name.split('/').length > 129) ||
    !checkoutPlan(baseline.files, objects)
  )
    return
  names.forEach(relativeName)
  check()
  const root = await mkdtemp(path.join(pool, 'w-'))
  const owned = await issuedDirectory(pool, root)
  let guard: Guard | undefined
  try {
    workspacePolicy(baseline, root)
    let verified = false
    const commit = await initializeLocalGit(root, base, baseline, {
      git,
      signal,
      verified() {
        verified = true
      },
    })
    if (!verified || commit !== objects.commit) invalid()
    check()
    const files = await inventory(root, git, objects, baseline.files, signal)
    guard = await guardCheckout(root, files, signal)
    await owned.assertOwned()
    check()
    return reserve({
      guard,
      owned,
      root,
      roots,
      receipt,
      objects,
      initial,
      taskId,
      memberId,
      check,
      signal,
    })
  } catch (error) {
    await guard?.discard()
    await removePrivate(root, owned)
    throw error
  }
}

async function removePrivate(root: string, owned: Owned) {
  if (await owned.stillOwned())
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
}

function reserve({
  guard,
  owned,
  root,
  roots,
  receipt,
  objects,
  initial,
  taskId,
  memberId,
  check,
  signal,
}: {
  guard: Guard
  owned: Owned
  root: string
  roots: string[]
  receipt: WorkspaceGrant['receipt']
  objects: GitPool
  initial: string[]
  taskId: string
  memberId: string
  check: (current: WorkspaceGrant) => void
  signal: AbortSignal
}): PreparedMember {
  const [source, base, pool] = roots
  const folder = path.basename(root)
  const expires = performance.now() + lifetimeMs
  let taken = false
  let revoked = false
  let finished: Promise<unknown> | undefined
  const cancel = () => {
    void dispose().catch(() => {})
  }
  const timer = setTimeout(cancel, lifetimeMs)
  timer.unref()
  signal.addEventListener('abort', cancel, { once: true })
  function detach() {
    signal.removeEventListener('abort', cancel)
    clearTimeout(timer)
  }
  async function discard() {
    detach()
    await guard.discard()
    await removePrivate(root, owned)
  }
  async function dispose() {
    revoked = true
    if (!taken) {
      taken = true
      finished = discard()
    }
    await finished
  }
  async function verifyOrigin(g: WorkspaceGrant) {
    const actual = await checkRoots(g.project, g.store, g.workspaces)
    if (actual.some((v, i) => roots[i] !== v)) invalid()
    const [ids, baseline] = await Promise.all([
      identities(roots),
      baselineManifest(base, receipt, { signal }),
      verifyPackDigests(path.join(base, receipt.id, 'git-hub'), objects, signal),
      owned.assertOwned(),
    ])
    if (ids.some((v, i) => initial[i] !== v) || baseline.gitPool?.commit !== objects.commit) invalid()
  }
  async function accept(g: WorkspaceGrant) {
    const active = () => {
      check(g)
      if (revoked || performance.now() >= expires) invalid()
    }
    let published = false
    let stage: Awaited<ReturnType<typeof stageRecord>> | undefined
    try {
      active()
      const record = {
        id: folder,
        source,
        pool,
        folder,
        original: receipt,
        checkpoint: receipt,
        taskId,
        memberId,
        mode: 'local-git',
        prepared: true,
        revision: 0,
        action: 'create',
        baseCommit: objects.commit,
        inode: owned.inode,
        createdAt: new Date().toISOString(),
      }
      const [write, tree, origin] = await Promise.allSettled([
        stageRecord(base, record, signal),
        guard.verify(),
        verifyOrigin(g),
      ] as const)
      if (write.status === 'rejected') throw write.reason
      stage = write.value
      if (tree.status === 'rejected') throw tree.reason
      if (origin.status === 'rejected') throw origin.reason
      active()
      // Hold the pins through journal validation and keep the recursive
      // change watch active across the last live authorization check.
      await stage.commit(record, owned.assertOwned, async () => {
        active()
        await guard.release(active)
        if (revoked || performance.now() >= expires) invalid()
      })
      published = true
      return handle(record)
    } finally {
      detach()
      try {
        await stage?.discard()
      } finally {
        if (!published) await discard()
      }
    }
  }
  return {
    async claim(g) {
      if (taken) return invalid()
      taken = true
      const pending = accept(g)
      finished = pending.then(
        () => undefined,
        () => undefined
      )
      return pending
    },
    dispose,
  }
}
