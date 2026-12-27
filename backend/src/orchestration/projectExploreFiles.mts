import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { errorInfo } from '../errorInfo.mts'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { channelFileAllowed } from './channelFiles.mts'
import { readSource } from './projectContext.mts'
import { contains, localDirectory } from './workspace/policy.mts'

const credential =
  /\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[\w-]{12,}|\bBearer\s+\S+|(?:token|secret|credential|authorization)["']?\s*[:=]\s*["']?[^\s"'&,;]+/i
const singleFile = 256 * 1024
const source =
  /\.(?:[cm]?[jt]sx?|py|rs|go|cs|java|kt|dart|php|rb|cpp|hpp|c|h|css|scss|html|json|vue|svelte|md|toml|ya?ml|xml|sql|txt|sh|ps1|swift|tsx|jsx|graphql|gradle|ini|properties)$/i
const skip = /(?:^|\/)(?:vendor|venv|members\.json|tasks\.json|.*-lock\.json|.*\.min\.[^/]+)(?:\/|$)/i
const readable = (name: string) =>
  channelFileAllowed(name) && !skip.test(name) && !name.includes('~') && name.split('/').length <= 14

export function rejectRead(): never {
  throw Object.assign(Error('只读探索已停止，请核对授权、文件范围和读取限额。'), {
    status: 403,
    code: 'PROJECT_READ_REJECTED',
  })
}

async function policy(base: string, options: { protectedPaths?: string[] }) {
  const root = await localDirectory(base)
  if (path.relative(path.resolve(base), root) !== '') rejectRead()
  await validateWorkspaceFile(root, 'neko-tree-probe', options)
  const reserved: string[] = []
  for (const item of options?.protectedPaths ?? []) {
    if (!item) continue
    if (!path.isAbsolute(item)) rejectRead()
    reserved.push(path.resolve(item))
    try {
      reserved.push(await realpath(item))
    } catch (error) {
      if (errorInfo(error).code !== 'ENOENT') throw error
    }
  }
  const protectedPath = (file: string) => reserved.some((dir) => contains(dir, file))
  if (protectedPath(root)) rejectRead()
  return { root, protectedPath, identity: await lstat(root) }
}

function same(
  a: { ino: unknown; dev: unknown; birthtimeMs: number },
  b: { ino: unknown; dev: unknown; birthtimeMs: number }
) {
  return a.ino === b.ino && a.dev === b.dev && a.birthtimeMs === b.birthtimeMs
}
async function boundedFile(absolute: string, info: import('node:fs').Stats, check: () => void) {
  const file = await open(
    absolute,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    const matches = (other: import('node:fs').Stats) =>
      other.isFile() &&
      other.nlink === 1 &&
      same(info, other) &&
      other.size === info.size &&
      other.mtimeMs === info.mtimeMs
    if (!matches(await file.stat()) || (await realpath(absolute)) !== absolute) rejectRead()
    // Bound the read itself, even when a process appends to the file while it is open.
    const bytes = Buffer.alloc(info.size + 1)
    let filled = 0
    while (filled < bytes.length) {
      check()
      const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, filled)
      if (!bytesRead) break
      filled += bytesRead
    }
    if (
      filled !== info.size ||
      !matches(await file.stat()) ||
      !matches(await lstat(absolute)) ||
      (await realpath(absolute)) !== absolute
    )
      rejectRead()
    return bytes.subarray(0, filled)
  } finally {
    await file.close()
  }
}

// The model cannot opt into build outputs or internal workspace files.
export function projectFiles(base: string, options: { protectedPaths?: string[] }, check: () => void) {
  let remainingFiles = 512,
    remainingBytes = 8 * 1024 * 1024,
    remainingEntries = 12000
  let initial: Awaited<ReturnType<typeof policy>>
  async function scope() {
    check()
    initial ??= await policy(base, options)
    const { root, identity } = initial
    if (!same(await lstat(root), identity) || (await realpath(root)) !== root) rejectRead()
    return initial
  }
  async function read(name: string) {
    if (!readable(name) || !source.test(name)) rejectRead()
    const { root, protectedPath } = await scope()
    const { absolute } = await validateWorkspaceFile(root, name, options)
    const info = await lstat(absolute)
    if (protectedPath(absolute) || !info.isFile() || info.nlink !== 1 || info.size > singleFile) rejectRead()
    remainingBytes -= info.size
    if (--remainingFiles < 0 || remainingBytes < 0) rejectRead()
    const data = await boundedFile(absolute, info, check)
    check()
    // Reuse the project source and credential checks, with no git command or project interpreter.
    const row = await readSource('', name, {}, { manualReview: true, bytes: async () => data }).catch(
      (error) => {
        if (error.code !== 'INVALID_PROJECT_CONTEXT') throw error
        return undefined
      }
    )
    if (!row || credential.test(row.body)) return
    return row.body.split(/\r\n?|\n/)
  }

  async function ordinaryFile(file: string) {
    const info = await lstat(file)
    return info.isFile() && info.nlink === 1 && info.size <= singleFile && (await realpath(file)) === file
  }

  async function openFolder(directory: string, root: string, protectedPath: (arg1: string) => unknown) {
    const absolute = path.join(root, directory)
    if (protectedPath(absolute)) rejectRead()
    await validateWorkspaceFile(root, directory ? `${directory}/neko-tree-probe` : 'neko-tree-probe', options)
    if ((await realpath(absolute)) !== absolute) rejectRead()
    return opendir(absolute)
  }

  async function* walk(subpath: string, matches: (arg1: string) => unknown) {
    const { root, protectedPath } = await scope()
    if (subpath && !readable(subpath)) rejectRead()
    const todo = [subpath]
    while (todo.length) {
      check()
      const directory = todo.shift()
      if (directory === undefined) break
      const stream = await openFolder(directory, root, protectedPath)
      for await (const entry of stream) {
        check()
        if (--remainingEntries < 0) rejectRead()
        const name = directory ? `${directory}/${entry.name}` : entry.name
        const full = path.join(root, name)
        if (entry.isSymbolicLink() || !readable(name) || protectedPath(full)) continue
        if (entry.isDirectory()) todo.push(name)
        else if (entry.isFile() && source.test(name) && matches(name) && (await ordinaryFile(full)))
          yield name
      }
    }
  }
  return { walk, read }
}
