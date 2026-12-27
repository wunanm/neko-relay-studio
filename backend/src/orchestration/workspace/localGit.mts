import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { inflateSync } from 'node:zlib'
import { errorInfo } from '../../errorInfo.mts'
import { baselineBytes } from './baseline.mts'
import type { GitPool } from './gitPool.mts'
import { importTree, privateGit, withTemporaryGit, writeLocalConfig } from './gitSandbox.mts'
import { sha256, type TreeFile } from './manifest.mts'
import { fail, limits, localDirectory } from './policy.mts'

function corrupt(): never {
  fail('BASELINE_CORRUPT', '独立 Git 基线校验失败。')
}

// Prefer a copy-on-write clone where supported. Even an administrator of a
// member repository must not have a writable link to the host's object pool.
async function copyVerified(
  source: string,
  dest: string,
  expected: string,
  signal?: AbortSignal,
  retain = false
) {
  const input = await lstat(source, { bigint: true })
  if (!input.isFile() || input.nlink !== 1n || input.size > limits.bytes * 2) corrupt()
  await copyFile(source, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  const output = await lstat(dest, { bigint: true })
  if (
    !output.isFile() ||
    output.nlink !== 1n ||
    output.size !== input.size ||
    (output.dev === input.dev && output.ino === input.ino)
  )
    corrupt()
  if (retain && output.size <= 16 * 1024 * 1024) {
    const data = await readFile(dest, { signal })
    if (sha256(data) !== expected) corrupt()
    return data
  }
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(dest, { signal })) digest.update(chunk)
  if (digest.digest('hex') !== expected) corrupt()
}

// Small Windows source files can be expanded directly from the verified
// pack, avoiding a second round of object lookups in external Git processes.
async function writePackedFiles(
  root: string,
  files: Record<string, TreeFile>,
  blobs: NonNullable<GitPool['blobs']>,
  pack: Buffer,
  signal?: AbortSignal
) {
  const entries = Object.entries(files)
  const dirs = new Set(entries.map(([name]) => path.dirname(name)))
  for (const dir of dirs) {
    signal?.throwIfAborted()
    if (dir !== '.') await mkdir(path.join(root, dir), { recursive: true })
  }
  async function write([name, item]: [string, TreeFile]) {
    signal?.throwIfAborted()
    const span = blobs[item.sha256]
    if (!span) corrupt()
    const [start, length] = span
    const data = inflateSync(pack.subarray(start, start + length), {
      maxOutputLength: Math.max(1, item.size),
    })
    if (data.length !== item.size || sha256(data) !== item.sha256) corrupt()
    await writeFile(path.join(root, name), data, { flag: 'wx', mode: 0o600, signal })
  }
  for (let i = 0; i < entries.length; i += 16) {
    const batch = await Promise.allSettled(entries.slice(i, i + 16).map(write))
    for (const result of batch) if (result.status === 'rejected') throw result.reason
  }
}

async function materializeShadowWorkspace(
  root: string,
  source: string,
  pool: GitPool,
  files: Record<string, TreeFile>,
  command: ReturnType<typeof privateGit>,
  signal?: AbortSignal
) {
  if (
    ![pool.commit, pool.tree, pool.pack].every((id) => /^[0-9a-f]{40}$/.test(id)) ||
    (await localDirectory(source)) !== source
  )
    corrupt()
  const git = path.join(root, '.git')
  await mkdir(git, { mode: 0o700 })
  await mkdir(path.join(git, 'refs', 'heads'), { recursive: true })
  const pack = path.join(git, 'objects', 'pack', `pack-${pool.pack}`)
  await mkdir(path.dirname(pack), { recursive: true })
  const direct =
    process.platform === 'win32' && pool.blobs && Object.values(files).every((f) => f.size <= 65536)
  const data = await copyVerified(
    path.join(source, 'base.pack'),
    `${pack}.pack`,
    pool.packSha256,
    signal,
    direct
  )
  await copyVerified(path.join(source, 'base.idx'), `${pack}.idx`, pool.indexSha256, signal)
  await writeLocalConfig(git, false)
  await writeFile(path.join(git, 'HEAD'), `${pool.commit}\n`, { flag: 'wx', signal })
  // Let Git validate the tree paths before expanding any files, including
  // Windows short-name aliases. No reference to the host survives publication.
  if (data && pool.blobs) {
    await command(root, ['-c', 'core.protectNTFS=true', 'read-tree', 'HEAD'])
    await writePackedFiles(root, files, pool.blobs, data, signal)
  } else await command(root, ['-c', 'checkout.workers=8', 'read-tree', '--reset', '-u', 'HEAD'])
  return pool.commit
}

async function* snapshotFiles(
  store: string,
  baseline: Awaited<ReturnType<typeof import('./baseline.mts').baselineManifest>>,
  signal?: AbortSignal
) {
  for (const [name, entry] of Object.entries<{ executable?: boolean }>(baseline.files)) {
    const data = await baselineBytes(store, baseline, name, signal)
    yield { name, data, executable: process.platform !== 'win32' && entry.executable }
  }
}

// A linked worktree left pointing at a real repository would give a CLI access
// to its remotes, history, hooks and other worktrees. Only the host sees the
// temporary link. Before publication keep the detached HEAD, index and object
// pack in the member's own .git and discard all references to the seed.
async function seal(root: string, seed: string) {
  const dir = path.join(root, '.git')
  const entries = await readdir(path.join(seed, 'worktrees'))
  if (entries.length !== 1) fail('GIT_BASE_INVALID', '独立工作树元数据不完整。')
  const metadata = path.join(seed, 'worktrees', entries[0])
  const pointer = (await readFile(dir, 'utf8')).trim()
  if (!pointer.startsWith('gitdir: ') || path.resolve(pointer.slice(8)) !== metadata)
    fail('GIT_BASE_INVALID', '工作树链接异常。')
  const head = (await readFile(path.join(metadata, 'HEAD'), 'utf8')).trim()
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) fail('GIT_BASE_INVALID', '成员工作树未分离。')
  await unlink(dir)
  await mkdir(dir)
  await mkdir(path.join(dir, 'refs', 'heads'), { recursive: true })
  for (const file of ['index', 'HEAD']) await rename(path.join(metadata, file), path.join(dir, file))
  await rename(path.join(seed, 'objects'), path.join(dir, 'objects'))
  await writeLocalConfig(dir, false)
  return head
}

export async function initializeLocalGit(
  root: string,
  store: string,
  baseline: Awaited<ReturnType<typeof import('./baseline.mts').baselineManifest>>,
  { git = 'git', signal }: { git?: string | null; signal?: AbortSignal } = {}
) {
  if (git === null) return null
  const command = privateGit(git, signal)
  try {
    await command(root, ['--version'])
  } catch (error) {
    if (errorInfo(error).code === 'ENOENT') return null
    throw error
  }
  if (baseline.gitPool)
    return materializeShadowWorkspace(
      root,
      path.join(store, baseline.id, 'git-hub'),
      baseline.gitPool,
      baseline.files,
      command,
      signal
    )
  // Plain directories, checkpoints and receipts created by earlier releases.
  return withTemporaryGit(path.dirname(root), command, async (seed: string) => {
    const stream = importTree('main', 1, snapshotFiles(store, baseline, signal))
    await command(seed, ['fast-import', '--quiet', '--depth=0'], stream)
    await command(seed, ['worktree', 'add', '--quiet', '--detach', root, 'refs/heads/main'])
    const commit = await seal(root, seed)
    await command(root, ['diff', '--quiet', '--no-ext-diff', '--no-textconv', 'HEAD', '--'])
    const status = await command(root, ['status', '--porcelain', '--untracked-files=all'])
    if (status.length) fail('GIT_BASE_INVALID', '独立 Git 初始提交未通过检查。')
    return commit
  })
}
