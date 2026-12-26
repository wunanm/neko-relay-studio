import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { errorInfo } from './errorInfo.mjs'
import { protectedFile } from './runtimeSafety.mjs'

export function createError(message: string, status = 500) {
  return Object.assign(new Error(message), { status })
}

export async function statOrNull(targetPath: string) {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if (errorInfo(error).code === 'ENOENT' || errorInfo(error).code === 'ENOTDIR') {
      return null
    }

    throw error
  }
}

export function normalizeComparablePath(value: string) {
  const resolved = path.resolve(value)

  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isWithin(root: string, target: string) {
  const relative = path.relative(normalizeComparablePath(root), normalizeComparablePath(target))

  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  )
}

export function safeResolve(root: string, relativePath: string) {
  if (
    typeof relativePath !== 'string' ||
    !relativePath ||
    relativePath.includes('\0') ||
    path.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath)
  ) {
    throw createError(`Invalid relative path: ${relativePath}`, 400)
  }

  const parts = relativePath.split('/')

  for (const part of parts) {
    if (
      !part ||
      part === '.' ||
      part === '..' ||
      part.includes('\\') ||
      (process.platform === 'win32' &&
        (/[:*?"<>|]/.test(part) ||
          /[. ]$/.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part)))
    ) {
      throw createError(`Unsafe path component: ${part}`, 400)
    }
  }

  const absolutePath = path.resolve(root, ...parts)

  if (!isWithin(root, absolutePath)) {
    throw createError(`Path escapes workspace: ${relativePath}`, 400)
  }

  return absolutePath
}

export async function assertSafeComponents(
  root: string,
  relativePath: string,
  { createParents = false } = {}
) {
  const absolutePath = safeResolve(root, relativePath)
  const parts = relativePath.split('/')

  let current = root

  for (let index = 0; index < parts.length - 1; index += 1) {
    current = path.join(current, parts[index])

    let stat = await statOrNull(current)

    if (!stat && createParents) {
      try {
        await mkdir(current)
      } catch (error) {
        if (errorInfo(error).code !== 'EEXIST') {
          throw error
        }
      }

      stat = await lstat(current)
    }

    if (!stat) {
      return absolutePath
    }

    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw createError(`Unsafe directory component: ${current}`, 400)
    }

    const canonical = await realpath(current)

    if (!isWithin(root, canonical)) {
      throw createError(`Directory escapes workspace: ${current}`, 400)
    }
  }

  const targetStat = await statOrNull(absolutePath)

  if (targetStat?.isSymbolicLink()) {
    throw createError(`Symbolic link rejected: ${relativePath}`, 400)
  }

  return absolutePath
}

export async function fingerprint(file: string) {
  const info = await statOrNull(file)
  if (!info) return null
  if (!info.isFile() || info.isSymbolicLink()) throw createError(`非普通文件：${file}`, 400)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

// Keep backups until the task record is durable.
type WorkspaceEdit = {
  path: string
  hash: string | null
  old: string | null
  source?: string
  content?: string | Uint8Array
}
type StagedEdit = WorkspaceEdit & { dest: string; backup?: string | null; temp?: string; done?: boolean }
export async function commitBatch(
  root: string,
  edits: WorkspaceEdit[],
  transaction?: { rollback: () => Promise<void>; cleanup: () => Promise<void> }[]
) {
  const staged: StagedEdit[] = []
  const cleanup = async () => {
    for (const item of staged) {
      for (const file of [item.temp, item.backup]) {
        if (file) await rm(file, { force: true }).catch(() => {})
      }
    }
  }
  const rollback = async () => {
    const failures = []
    for (const item of [...staged].reverse()) {
      if (!item.done) continue
      try {
        if ((await fingerprint(item.dest)) !== item.hash) throw Error('并发修改')
        if (item.backup) await rename(item.backup, item.dest)
        else await rm(item.dest, { force: true })
      } catch {
        failures.push(item.backup || item.dest)
        item.backup = null
      }
    }
    await cleanup()
    if (failures.length) throw createError(`请手动恢复：${failures.join(', ')}`, 409)
  }
  try {
    for (const edit of edits) {
      if (protectedFile(edit.path)) throw createError('禁止写入受保护的项目文件', 403)
      const dest = await assertSafeComponents(root, edit.path, { createParents: true })
      const id = path.join(path.dirname(dest), `.relay-write-${randomUUID()}`)
      const item: StagedEdit = { ...edit, dest }
      staged.push(item)
      if (edit.hash !== null) {
        item.temp = `${id}.tmp`
        if (edit.source) await copyFile(edit.source, item.temp, 1)
        else if (edit.content === undefined) throw createError('缺少交付内容', 400)
        else await writeFile(item.temp, edit.content, { flag: 'wx' })
        if ((await fingerprint(item.temp)) !== edit.hash) throw createError('交付内容已变化', 409)
      }
      if (edit.old !== null) {
        item.backup = `${id}-backup.tmp`
        await copyFile(dest, item.backup, 1)
        if ((await fingerprint(item.backup)) !== edit.old) throw createError(`文件冲突：${edit.path}`, 409)
      }
    }
    for (const item of staged) {
      await assertSafeComponents(root, item.path)
      if ((await fingerprint(item.dest)) !== item.old) throw createError(`文件冲突：${item.path}`, 409)
      if (item.temp) await rename(item.temp, item.dest)
      else await rm(item.dest)
      item.done = true
    }
  } catch (err) {
    await rollback()
    throw err
  }
  if (transaction) transaction.push({ rollback, cleanup })
  else await cleanup()
}
