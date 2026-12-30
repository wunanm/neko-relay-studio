import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { objectArgument } from './acpJson.mts'
import {
  normalizeRelativePath,
  readWorkspaceText,
  validateWorkspaceFile,
  writeWorkspaceText,
} from './handoffBuilder.mts'
import { channelFileAllowed, singleFileLimit } from './workspaceFilePolicy.mts'

export type AcpFileGrant = {
  shadowRoot: string
  writeScope: readonly string[]
  references: readonly string[]
  byteLimit: number
  report?: (operation: 'read_file' | 'write_file', file: string, bytes: number) => void
}
function deny(): never {
  throw Object.assign(Error('ACP 文件请求超出本步骤授权，未交付修改。'), { code: 'ACP_FILE_DENIED' })
}
function tooLarge(): never {
  throw Object.assign(Error('单个文件超出授权大小上限，未交付修改。'), { code: 'ACP_FILE_TOO_LARGE' })
}
function checkedName(name: string) {
  if (!channelFileAllowed(name) || normalizeRelativePath(name) !== name) deny()
  return name
}
function checkText(text: string) {
  if (typeof text !== 'string' || text.includes('\0') || Buffer.from(text).toString() !== text) deny()
  return Buffer.byteLength(text)
}
function range(text: string, line: unknown, limit: unknown) {
  if (line === undefined && limit === undefined) return text
  const number = (value: unknown, otherwise: number) => {
    if (value === undefined || value === null) return otherwise
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) deny()
    return value
  }
  const start = number(line, 1) - 1
  // Keep the original line endings, including any final newline.
  const lines = text.split(/(?<=\n)/)
  return lines.slice(start, start + number(limit, lines.length)).join('')
}
export const readMethods = new Set(['fs/readTextFile', 'fs/read_text_file'])
export const writeMethods = new Set(['fs/writeTextFile', 'fs/write_text_file'])

// The driver sees disposable file names for stat(), never the checkout path.
// The host stages edits in memory and writes only after a successful end_turn.
export async function prepareAcpFiles(grant: AcpFileGrant, folder: string, signal: AbortSignal) {
  const { shadowRoot: root, report } = grant
  const scope = new Set(grant.writeScope.map(checkedName))
  const visible = new Set([...scope, ...grant.references.map(checkedName)])
  if (!scope.size || visible.size > 256 || !Number.isSafeInteger(grant.byteLimit) || grant.byteLimit <= 0)
    deny()
  const base = await lstat(root)
  if (
    !base.isDirectory() ||
    !(await lstat(folder)).isDirectory() ||
    (await realpath(root)) !== root ||
    (await realpath(folder)) !== folder ||
    root === folder
  )
    deny()
  const snapshot = new Map<string, string | undefined>()
  const staged = new Map<string, string>()
  const limit = Math.min(grant.byteLimit, 1024 * 1024)
  let total = 0,
    edits = 0,
    reads = 0
  async function source(name: string) {
    const { absolute } = await validateWorkspaceFile(root, name)
    const info = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) return undefined
    if (!info.isFile() || info.nlink !== 1) deny()
    if (info.size > singleFileLimit) tooLarge()
    const { content } = await readWorkspaceText(root, name)
    if (checkText(content) !== info.size) deny()
    return content
  }
  for (const name of visible) {
    signal.throwIfAborted()
    const content = await source(name)
    snapshot.set(name, content)
    const target = path.join(folder, name)
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    if (content !== undefined) {
      const bytes = Buffer.byteLength(content)
      total += bytes
      if (total > 4 * 1024 * 1024) deny()
      // Only metadata is mirrored. Direct local writes to these placeholders
      // are never collected as tool output.
      await writeFile(target, Buffer.alloc(bytes, 32), { flag: 'wx', mode: 0o600 })
    }
  }
  function resolve(value: unknown) {
    if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) deny()
    if (process.platform !== 'win32' && value.includes('\\')) deny()
    const normalized = value.replaceAll('\\', '/')
    if (normalized.startsWith('//')) deny()
    const prefix = `${folder.replaceAll('\\', '/')}/`
    const relative = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized
    if (!visible.has(relative)) deny()
    return relative
  }
  function permission(tool: Record<string, unknown>) {
    // Kimi v1 supplies FileEditToolCallContent instead of a locations list.
    // A title or a free-text permission prompt alone never authorizes a write.
    const diffOnly =
      tool.kind === undefined &&
      typeof tool.title === 'string' &&
      /^(?:WriteFile|StrReplaceFile)(?:: |$)/.test(tool.title)
    if (!diffOnly && tool.kind !== 'edit' && tool.kind !== 'read') return false
    const locations = diffOnly ? tool.content : tool.locations
    if (!Array.isArray(locations) || !locations.length || locations.length > 8) return false
    try {
      return locations.every(
        (location) =>
          objectArgument(location) &&
          (!diffOnly || location.type === 'diff') &&
          (tool.kind === 'read' ? visible : scope).has(resolve(location.path))
      )
    } catch {
      return false
    }
  }
  let sealed = false
  async function request(method: string, params: Record<string, unknown>) {
    signal.throwIfAborted()
    if (sealed) deny()
    const file = resolve(params.path)
    await validateWorkspaceFile(root, file)
    signal.throwIfAborted()
    if (sealed) deny()
    if (readMethods.has(method)) {
      const text = staged.get(file) ?? snapshot.get(file)
      if (text === undefined) throw Object.assign(Error('文件不存在。'), { code: 'ACP_FILE_MISSING' })
      const content = range(text, params.line, params.limit)
      const bytes = Buffer.byteLength(content)
      reads += bytes
      if (reads > 8 * 1024 * 1024) deny()
      report?.('read_file', file, bytes)
      return { content }
    }
    if (!writeMethods.has(method) || !scope.has(file) || typeof params.content !== 'string') deny()
    const size = checkText(params.content)
    edits += size
    if (size > singleFileLimit || size > limit) tooLarge()
    if (edits > 4 * 1024 * 1024) deny()
    if (
      [...staged.entries()].reduce((n, [key, s]) => n + (key === file ? 0 : Buffer.byteLength(s)), size) >
      limit
    )
      deny()
    staged.set(file, params.content)
    report?.('write_file', file, size)
    return {}
  }
  async function commit(currentGrant: () => boolean = () => true) {
    if (sealed || !staged.size) deny()
    sealed = true
    signal.throwIfAborted()
    const current = await lstat(root)
    if (
      !current.isDirectory() ||
      base.dev !== current.dev ||
      base.ino !== current.ino ||
      (await realpath(root)) !== root
    )
      deny()
    for (const file of staged.keys()) if ((await source(file)) !== snapshot.get(file)) deny()
    for (const [file, value] of staged) {
      signal.throwIfAborted()
      if (!currentGrant()) deny()
      await writeWorkspaceText(root, file, value)
    }
  }
  return {
    folder,
    request,
    permission,
    commit,
    close() {
      sealed = true
      staged.clear()
      snapshot.clear()
    },
  }
}
export type AcpFiles = Awaited<ReturnType<typeof prepareAcpFiles>>
