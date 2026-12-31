import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { errorInfo } from './errorInfo.mts'
import { childEnv, localWorkspace, protectedFile } from './runtimeSafety.mts'

import { httpError } from './storage.mts'

// 使用分段构造，避免源码本身被外层回复解包器识别为文件边界。
const FILE_SUFFIX = '>'.repeat(3)
const END_MARKER = `${'<'.repeat(3)}END_FILE${FILE_SUFFIX}`

const MAX_PREVIEW_BYTES = 5 * 1024 * 1024
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024
const MAX_FILES = 200
function comparablePath(value: string) {
  const normalized = path.resolve(value)

  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isInside(root: string, target: string) {
  const base = comparablePath(root)
  const candidate = comparablePath(target)
  const prefix = base.endsWith(path.sep) ? base : base + path.sep

  return candidate !== base && candidate.startsWith(prefix)
}

async function statIfPresent(target: string) {
  try {
    return await lstat(target)
  } catch (error) {
    if (errorInfo(error).code === 'ENOENT') {
      return null
    }

    if (errorInfo(error).code === 'ENOTDIR') {
      throw httpError(400, '目标路径的父级不是目录。')
    }

    throw error
  }
}

export function normalizeRelativePath(relPath: string) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw httpError(400, '文件路径不能为空。')
  }

  if (relPath.includes('\0') || /[^\0\x20-\uffff]|\x7f/.test(relPath)) {
    throw httpError(400, '文件路径包含非法控制字符。')
  }

  if (path.isAbsolute(relPath) || path.win32.isAbsolute(relPath) || /^[a-zA-Z]:/.test(relPath)) {
    throw httpError(400, '仅允许工作区内的相对路径。')
  }

  const parts = relPath.replaceAll('\\', '/').split('/')

  if (
    parts.some(
      (part) =>
        !part ||
        part === '..' ||
        part === '.' ||
        /[<>:"|?*]/.test(part) ||
        /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part)
    )
  ) {
    throw httpError(400, `不安全的文件路径：${relPath}`)
  }

  return parts.join('/')
}

export function resolveSafePath(workspacePath: string, relPath: string) {
  const relative = normalizeRelativePath(relPath)
  const root = path.resolve(workspacePath)
  const absTarget = path.resolve(root, relative)

  if (!isInside(root, absTarget)) {
    throw httpError(400, '禁止访问工作区以外的文件。')
  }

  return absTarget
}

export async function ensureWorkspace(workspacePath: string) {
  if (typeof workspacePath !== 'string' || !workspacePath.trim() || workspacePath.includes('\0')) {
    throw httpError(400, '工作区路径无效。')
  }

  if (!localWorkspace(workspacePath)) throw httpError(403, '请选择本机非敏感项目目录。')
  const absolute = path.resolve(workspacePath.trim())

  if (absolute === path.parse(absolute).root) {
    throw httpError(400, '请使用独立项目目录作为工作区。')
  }

  await mkdir(absolute, { recursive: true })

  const info = await lstat(absolute)

  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw httpError(400, '工作区必须是普通目录。')
  }

  const physical = await realpath(absolute)
  if (!localWorkspace(physical)) throw httpError(403, '禁止使用敏感配置目录。')
  return physical
}

function concurrentOnly<T>(load: (dir: string) => Promise<T>) {
  const pending = new Map<string, Promise<T>>()
  return (dir: string) => {
    const active = pending.get(dir)
    if (active) return active
    const request = load(dir).finally(() => pending.delete(dir))
    pending.set(dir, request)
    return request
  }
}

function directoryChecks() {
  return { stat: concurrentOnly(statIfPresent), physical: concurrentOnly((dir) => realpath(dir)) }
}

// One automatic probe over a canonical root. Siblings may await the same
// directory operation, never a completed result or another leaf's checks.
export function reconFileValidator(root: string, protectedPaths: string[] = []) {
  const parents = directoryChecks()
  return (relative: string) => checkWorkspaceFile(root, relative, { protectedPaths }, parents)
}

type FileOptions = { protectedPaths?: string[]; internal?: boolean }
export function validateWorkspaceFile(workspacePath: string, relPath: string, options: FileOptions = {}) {
  return checkWorkspaceFile(workspacePath, relPath, options)
}

// 同时检查目录链，防止已有符号链接或 Windows Junction 绕过字符串校验。
async function checkWorkspaceFile(
  workspacePath: string,
  relPath: string,
  { protectedPaths = [], internal = false }: FileOptions,
  parents?: ReturnType<typeof directoryChecks>
) {
  if (typeof workspacePath !== 'string' || !workspacePath.trim() || !localWorkspace(workspacePath))
    throw httpError(403, '请选择本机非敏感项目目录。')
  const relative = normalizeRelativePath(relPath)
  if (protectedFile(relative) && !(internal && /^\.relay\/attachments\/[\w.-]+$/.test(relative)))
    throw httpError(403, '禁止访问受保护的项目文件。')
  const root = path.resolve(workspacePath)
  const target = resolveSafePath(root, relative)

  const rootInfo = await (parents?.stat ?? statIfPresent)(root)

  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
    throw httpError(400, '工作区不存在或不是安全目录。')
  }

  const physicalRoot = await (parents?.physical ?? realpath)(root)
  if (parents && comparablePath(root) !== comparablePath(physicalRoot))
    throw httpError(400, '工作区真实路径已改变。')
  if (!localWorkspace(physicalRoot)) throw httpError(403, '禁止使用敏感配置目录。')
  await checkPathComponents(root, physicalRoot, relative, parents)

  const physicalTarget = path.resolve(physicalRoot, relative)

  for (const protectedPath of protectedPaths) {
    if (!protectedPath) continue

    const reserved = comparablePath(protectedPath)

    if (comparablePath(target) === reserved || comparablePath(physicalTarget) === reserved) {
      throw httpError(400, '该文件由接力服务管理，禁止通过任务接口访问。')
    }
  }

  return {
    relative,
    absolute: target,
  }
}

async function checkPathComponents(
  root: string,
  physicalRoot: string,
  relative: string,
  parents?: ReturnType<typeof directoryChecks>
) {
  const parts = relative.split('/')

  let current = root

  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index])

    const directory = index < parts.length - 1 ? parents : undefined
    const info = await (directory?.stat ?? statIfPresent)(current)

    if (!info) {
      if (parents) throw httpError(400, '检索路径已不存在。')
      break
    }

    if (info.isSymbolicLink()) {
      throw httpError(400, '禁止通过符号链接或目录联接访问文件。')
    }

    const physical = await (directory?.physical ?? realpath)(current)

    if (
      !isInside(physicalRoot, physical) ||
      (parents && comparablePath(current) !== comparablePath(physical))
    ) {
      throw httpError(400, '文件真实路径超出工作区。')
    }

    if (index < parts.length - 1 && !info.isDirectory()) {
      throw httpError(400, '目标文件的父路径不是目录。')
    }

    if (index === parts.length - 1) {
      if (!info.isFile()) {
        throw httpError(400, '目标必须是普通文件。')
      }

      if (info.nlink > 1) {
        throw httpError(400, '禁止访问具有多个硬链接的文件。')
      }
    }
  }
}

export async function writeWorkspaceText(
  workspacePath: string,
  relPath: string,
  content: string,
  options = {}
) {
  const checked = await validateWorkspaceFile(workspacePath, relPath, options)

  const parent = path.dirname(checked.absolute)

  await mkdir(parent, { recursive: true })

  await validateWorkspaceFile(workspacePath, relPath, options)

  const temporary = path.join(parent, `.relay-write-${randomUUID()}.tmp`)

  try {
    await writeFile(temporary, content, {
      encoding: 'utf8',
      flag: 'wx',
    })

    await validateWorkspaceFile(workspacePath, relPath, options)
    await rename(temporary, checked.absolute)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }

  return checked
}

export async function readWorkspaceText(workspacePath: string, relPath: string, options = {}) {
  const checked = await validateWorkspaceFile(workspacePath, relPath, options)

  const info = await statIfPresent(checked.absolute)

  if (!info) {
    throw httpError(404, '文件不存在。')
  }

  if (info.size > MAX_PREVIEW_BYTES) {
    throw httpError(413, '文件超过 5 MiB 预览限制。')
  }

  const content = await readFile(checked.absolute, 'utf8')

  if (content.includes('\0')) {
    throw httpError(415, '该文件不是可预览的文本文件。')
  }

  return {
    path: checked.relative,
    content,
  }
}

function stripOuterFence(lines: string[]) {
  let start = 0
  let end = lines.length - 1

  while (start <= end && !lines[start].trim()) {
    start += 1
  }

  while (end >= start && !lines[end].trim()) {
    end -= 1
  }

  if (start < end) {
    const opening = lines[start].trim().match(/^(`{3,}|~{3,})(?:[^`~]*)$/)

    if (opening && lines[end].trim() === opening[1]) {
      return lines.slice(start + 1, end)
    }
  }

  return lines
}

export function parseFileBlocks(rawResponse: string) {
  if (typeof rawResponse !== 'string' || !rawResponse.trim()) {
    throw httpError(400, 'rawResponse 不能为空。')
  }

  if (Buffer.byteLength(rawResponse, 'utf8') > MAX_RESPONSE_BYTES) {
    throw httpError(413, 'GPT 回复超过 20 MiB 限制。')
  }

  const lines = rawResponse
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')

  const files = []
  const seen = new Set()

  let current: { path: string; lines: string[] } | null = null

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const trimmed = line.trim()
    const start = trimmed.match(/^<{3}FILE:\s*(.*?)>{3}$/)

    if (start) {
      if (current) {
        throw httpError(400, `第 ${index + 1} 行出现嵌套文件标记。`)
      }

      const relative = normalizeRelativePath(start[1].trim())

      const key = process.platform === 'win32' ? relative.toLowerCase() : relative

      if (seen.has(key)) {
        throw httpError(400, `回复中存在重复文件：${relative}`)
      }

      if (files.length >= MAX_FILES) {
        throw httpError(413, `单次最多允许写入 ${MAX_FILES} 个文件。`)
      }

      seen.add(key)
      current = {
        path: relative,
        lines: [],
      }

      continue
    }

    if (trimmed === END_MARKER) {
      if (!current) {
        throw httpError(400, '发现没有对应开始标记的文件结束标记。')
      }

      const contentLines = stripOuterFence(current.lines)
      const content = contentLines.length ? `${contentLines.join('\n')}\n` : ''

      files.push({
        path: current.path,
        content,
      })

      current = null
      continue
    }

    if (current) {
      current.lines.push(line)
    }
  }

  if (current) {
    throw httpError(400, `文件块未正确结束：${current.path}`)
  }

  if (files.length === 0) {
    throw httpError(400, '未识别到任何有效的 FILE 文件块。')
  }

  function processFile(file: { path: string }) {
    const parts = file.path.split('/')

    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/')
      const key = process.platform === 'win32' ? parent.toLowerCase() : parent

      if (seen.has(key)) {
        throw httpError(400, `文件与目录路径发生冲突：${file.path}`)
      }
    }
  }
  for (const file of files) {
    processFile(file)
  }

  return files
}

export function checkJavaScriptSyntax(absTarget: string) {
  return new Promise<{ passed: boolean; message: string }>((resolve) => {
    execFile(
      process.execPath,
      ['--check', absTarget],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...childEnv(), ELECTRON_RUN_AS_NODE: '1' },
        timeout: 20000,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolve({
          passed: !error,
          message: error ? (stderr || error.message || stdout).trim().slice(0, 4000) : '',
        })
      }
    )
  })
}
