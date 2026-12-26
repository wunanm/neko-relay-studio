import { errorInfo } from '../../errorInfo.mjs'
import { mkdir, readFile, readdir, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fail } from './policy.mjs'
import { baselineBytes } from './baseline.mjs'
import { privateGit, importTree, withTemporaryGit, writeLocalConfig } from './gitSandbox.mjs'

async function* snapshotFiles(
  store: string,
  baseline: Awaited<ReturnType<typeof import('./baseline.mjs').baselineManifest>>,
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
  baseline: Awaited<ReturnType<typeof import('./baseline.mjs').baselineManifest>>,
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
