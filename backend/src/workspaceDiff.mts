import { execFile } from 'node:child_process'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { createFileDiff, parseUnifiedPatch } from './diffHunks.mjs'
import { errorInfo } from './errorInfo.mjs'
import { childEnv, gitArgs, localWorkspace, protectedFile } from './runtimeSafety.mjs'
import { assertSafeComponents, createError, safeResolve, statOrNull } from './workspaceFiles.mjs'

const execFileAsync = promisify(execFile)

const MAX_UNTRACKED_BYTES = 256 * 1024
const MAX_GIT_BUFFER = 128 * 1024 * 1024

const EXCLUDED_DIRECTORIES = new Set(['.git', '.relay', 'node_modules', 'dist'])

function gitEnvironment() {
  const env = childEnv('GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL')

  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
  ]) {
    delete env[key]
  }

  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    LC_ALL: 'C',
  }
}

async function git(workspacePath: string, args: string[], options = {}) {
  const { stdout } = await execFileAsync('git', gitArgs(['-C', workspacePath, ...args]), {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: MAX_GIT_BUFFER,
    env: gitEnvironment(),
    ...options,
  })

  return stdout
}

async function tryGit(workspacePath: string, args: string[]) {
  try {
    return await git(workspacePath, args)
  } catch {
    return null
  }
}

function isExcluded(relativePath: string) {
  if (protectedFile(relativePath)) return true
  const parts = relativePath.split('/')

  if (parts.some((part: string) => EXCLUDED_DIRECTORIES.has(part.toLowerCase()))) {
    return true
  }

  const name = parts.at(-1) ?? ''

  if (/^\.relay-write-.*\.tmp$/i.test(name)) {
    return true
  }

  return name.toLowerCase() === 'handoff_to_gpt.md'
}

function splitNullTerminated(output: string) {
  return output.split('\0').filter((item) => item.length > 0)
}

async function assertDirectoryRoot(directory: string) {
  const absolutePath = path.resolve(directory)
  if (!localWorkspace(absolutePath)) throw createError('请选择非敏感项目目录。', 403)
  const stat = await lstat(absolutePath)

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw createError(`Unsafe workspace directory: ${absolutePath}`, 400)
  }

  const root = await realpath(absolutePath)
  if (!localWorkspace(root)) throw createError('请选择非敏感项目目录。', 403)
  return root
}

async function walkRegularFiles(root: string) {
  const files: string[] = []

  async function walk(directory: string, prefix = '') {
    const entries = await readdir(directory, {
      withFileTypes: true,
    })

    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name

      if (isExcluded(relativePath)) {
        continue
      }

      const absolutePath = safeResolve(root, relativePath)
      const stat = await lstat(absolutePath)

      if (stat.isSymbolicLink()) {
        continue
      }

      if (stat.isDirectory()) {
        await walk(absolutePath, relativePath)
      } else if (stat.isFile()) {
        files.push(relativePath)
      }
    }
  }

  await walk(root)

  return files
}

async function isGitWorkspace(workspacePath: string) {
  const result = await tryGit(workspacePath, ['rev-parse', '--is-inside-work-tree'])

  return result?.trim() === 'true'
}

async function getGitHead(workspacePath: string) {
  const result = await tryGit(workspacePath, ['rev-parse', '--verify', 'HEAD'])

  return result?.trim() || null
}

async function getGitBranch(workspacePath: string) {
  const result = await tryGit(workspacePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])

  return result?.trim() || null
}

async function inspectTextFile(absolutePath: string) {
  const stat = await statOrNull(absolutePath)

  if (!stat?.isFile() || stat.isSymbolicLink()) {
    return null
  }

  const handle = await open(absolutePath, 'r')

  try {
    const buffer = Buffer.allocUnsafe(64 * 1024)
    const chunks = []

    let bytes = 0
    let lineCount = 0
    let lastByte = null
    let oversized = false

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)

      if (bytesRead === 0) {
        break
      }

      const chunk = buffer.subarray(0, bytesRead)

      if (chunk.includes(0)) {
        return null
      }

      for (let index = 0; index < bytesRead; index += 1) {
        if (chunk[index] === 10) {
          lineCount += 1
        }
      }

      bytes += bytesRead
      lastByte = chunk[bytesRead - 1]

      if (!oversized && bytes <= MAX_UNTRACKED_BYTES) {
        chunks.push(Buffer.from(chunk))
      } else {
        oversized = true
        chunks.length = 0
      }
    }

    if (bytes > 0 && lastByte !== 10) {
      lineCount += 1
    }

    return {
      bytes,
      lineCount,
      oversized,
      text: oversized ? null : Buffer.concat(chunks).toString('utf8'),
    }
  } finally {
    await handle.close()
  }
}

async function createNewFileDiff(root: string, relativePath: string, status: string) {
  const absolutePath = await assertSafeComponents(root, relativePath)

  const info = await inspectTextFile(absolutePath)

  if (!info) {
    return null
  }

  const file = createFileDiff(relativePath, status)

  file.additions = info.lineCount

  if (info.oversized) {
    file.hunks.push({
      header: `@@ -0,0 +1,${info.lineCount} @@`,
      lines: [
        {
          type: 'context',
          oldLine: null,
          newLine: null,
          content:
            `[文件过大，已省略正文：${info.bytes} bytes，` + `共 ${info.lineCount} 行，预览上限 256 KB]`,
        },
      ],
    })

    return file
  }

  if (info.lineCount === 0) {
    return file
  }

  const lines = (info.text ?? '').split('\n')

  if (lines.at(-1) === '') {
    lines.pop()
  }

  file.hunks.push({
    header: `@@ -0,0 +1,${lines.length} @@`,
    lines: lines.map((content, index) => ({
      type: 'add' as const,
      oldLine: null,
      newLine: index + 1,
      content: content.replace(/\r$/, ''),
    })),
  })

  return file
}

async function trackedFileIsBinary(root: string, relativePath: string, status: string, prefix: string) {
  if (status !== 'D') {
    const absolutePath = await assertSafeComponents(root, relativePath)
    const stat = await statOrNull(absolutePath)

    if (stat && !stat.isFile()) {
      return true
    }

    if (stat && !(await inspectTextFile(absolutePath))) {
      return true
    }
  }

  if (status !== 'A') {
    const objectName = `HEAD:${prefix}${relativePath}`

    const objectType = await tryGit(root, ['cat-file', '-t', objectName])

    if (objectType?.trim() !== 'blob') {
      return true
    }

    const original = await git(root, ['cat-file', 'blob', objectName], { encoding: 'buffer' })

    if (!Buffer.isBuffer(original)) throw createError('Git 未返回原始文件内容。')
    if (original.includes(0)) {
      return true
    }
  }

  return false
}

function finalizeDiff(isGitRepo: boolean, branch: unknown, files: ReturnType<typeof createFileDiff>[]) {
  files.sort((a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const summary = {
    filesChanged: files.length,
    additions: 0,
    deletions: 0,
  }

  for (const file of files) {
    summary.additions += file.additions
    summary.deletions += file.deletions
  }

  return {
    isGitRepo,
    branch,
    summary,
    files,
  }
}

/**
 * 计算当前工作区相对 HEAD 的结构化 Unified Diff。
 * 同时包含暂存区、工作树和未追踪文本文件。
 */
export async function computeUnifiedDiff(
  workspacePath: string,
  { protectedPaths = [] }: { protectedPaths?: string[] } = {}
) {
  const root = await assertDirectoryRoot(workspacePath)

  const protectedFiles = new Set(protectedPaths.map((file) => path.resolve(file).toLowerCase()))
  const hidden = (name: string) =>
    isExcluded(name) || protectedFiles.has(path.resolve(root, name).toLowerCase())
  const isGitRepo = await isGitWorkspace(root)
  const files = []

  if (!isGitRepo) {
    const paths = await walkRegularFiles(root)

    for (const relativePath of paths) {
      if (hidden(relativePath)) continue
      const file = await createNewFileDiff(root, relativePath, 'U')

      if (file) {
        files.push(file)
      }
    }

    return finalizeDiff(false, null, files)
  }

  const [branch, head] = await Promise.all([getGitBranch(root), getGitHead(root)])

  const seen = new Set()

  async function applyHead() {
    const prefix = (await git(root, ['rev-parse', '--show-prefix'])).replace(/\r?\n$/, '')

    // 使用 NUL 分隔的状态清单，避免空格、中文和特殊文件名被误解析。
    const statusOutput = await git(root, [
      'diff',
      'HEAD',
      '--name-status',
      '-z',
      '--no-renames',
      '--relative',
      '--no-ext-diff',
      '--no-color',
      '--',
      '.',
    ])

    const tokens = splitNullTerminated(statusOutput)

    for (let index = 0; index < tokens.length; index += 2) {
      const rawStatus = tokens[index]
      const relativePath = tokens[index + 1]

      if (!relativePath || hidden(relativePath) || seen.has(relativePath)) {
        continue
      }

      seen.add(relativePath)

      const status = ['A', 'D', 'M', 'U'].includes(rawStatus[0]) ? rawStatus[0] : 'M'

      try {
        if (await trackedFileIsBinary(root, relativePath, status, prefix)) {
          continue
        }
      } catch (error) {
        if (errorInfo(error).status === 400 || errorInfo(error).code === 'ENOENT') {
          continue
        }

        throw error
      }

      // 每个文件独立解析，避免依赖 diff --git 的文件名转义规则。
      const patch = await git(root, [
        '--literal-pathspecs',
        'diff',
        'HEAD',
        '--unified=3',
        '--no-color',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--relative',
        '--text',
        '--',
        relativePath,
      ])

      files.push(parseUnifiedPatch(relativePath, status, patch))
    }
  }
  if (head) {
    await applyHead()
  }

  // unborn HEAD 时，暂存文件和未追踪文件均视作新增文件。
  const untrackedArgs = ['ls-files', '-z', '--others', '--exclude-standard']

  if (!head) {
    untrackedArgs.push('--cached')
  }

  untrackedArgs.push('--', '.')

  const untrackedOutput = await git(root, untrackedArgs)

  for (const relativePath of splitNullTerminated(untrackedOutput)) {
    if (hidden(relativePath) || seen.has(relativePath)) {
      continue
    }

    seen.add(relativePath)

    try {
      const file = await createNewFileDiff(root, relativePath, 'A')

      if (file) {
        files.push(file)
      }
    } catch (error) {
      if (errorInfo(error).status === 400 || errorInfo(error).code === 'ENOENT') {
        continue
      }

      throw error
    }
  }

  return finalizeDiff(true, branch, files)
}
