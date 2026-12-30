import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { resolveSafePath, validateWorkspaceFile } from './handoffBuilder.mts'
import { childEnv } from './runtimeSafety.mts'
import { httpError } from './storage.mts'
import { exclusion } from './workspaceFilePolicy.mts'

const IGNORED_NAMES = new Set([
  '.git',
  '.relay',
  '.svn',
  '.hg',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
])

const MAX_ENTRIES = 600
const MAX_DEPTH = 6

/**
 * 递归扫描工作区真实本地文件树，供桌面端文件资源管理器直接浏览所有磁盘文件。
 */
export async function listWorkspaceTree(
  workspacePath: string,
  artifacts: { path?: string; author?: string }[] = [],
  options: { protectedPaths?: string[] } = {}
) {
  const root = path.resolve(workspacePath)
  await validateWorkspaceFile(root, 'neko-tree-probe', options)
  const reserved = new Set(options.protectedPaths?.map((p) => path.resolve(p).toLowerCase()))
  const authorByPath = new Map()
  for (const item of artifacts) {
    if (item?.path) {
      authorByPath.set(item.path.replaceAll('\\', '/').toLowerCase(), item.author)
    }
  }

  let count = 0
  let truncated = false

  type TreeEntry =
    | { name: string; path: string; kind: 'dir'; children: TreeEntry[] }
    | { name: string; path: string; kind: 'file'; size: number; mtime: string | null; author: string | null }
  async function readableDir(relPath: string) {
    return !!(await validateWorkspaceFile(root, `${relPath}/neko-tree-probe`, options).catch(() => null))
  }
  async function metadata(fullPath: string, relPath: string) {
    try {
      await validateWorkspaceFile(root, relPath, options)
      const info = await lstat(fullPath)
      if (info.isFile() && info.nlink === 1) return { size: info.size, mtime: info.mtime.toISOString() }
    } catch {
      return
    }
  }
  async function walk(currentDir: string, relPrefix: string, depth: number): Promise<TreeEntry[]> {
    if (depth > MAX_DEPTH || count >= MAX_ENTRIES) {
      truncated = true
      return []
    }

    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return []
    }

    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) {
        return a.isDirectory() ? -1 : 1
      }
      return a.name.localeCompare(b.name, 'en')
    })

    const nodes: TreeEntry[] = []
    for (const entry of entries) {
      if (count >= MAX_ENTRIES) {
        truncated = true
        break
      }
      if (
        entry.isSymbolicLink() ||
        exclusion(entry.name, entry.isDirectory(), []) ||
        reserved.has(path.join(currentDir, entry.name).toLowerCase()) ||
        IGNORED_NAMES.has(entry.name.toLowerCase()) ||
        entry.name.startsWith('.relay-write-')
      ) {
        continue
      }

      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      const fullPath = path.join(currentDir, entry.name)

      if (entry.isDirectory()) {
        count += 1
        if (!(await readableDir(relPath))) continue
        const children = await walk(fullPath, relPath, depth + 1)
        nodes.push({
          name: entry.name,
          path: relPath,
          kind: 'dir',
          children,
        })
      } else if (entry.isFile()) {
        count += 1
        const meta = await metadata(fullPath, relPath)
        if (!meta) continue
        const { size, mtime } = meta
        nodes.push({
          name: entry.name,
          path: relPath,
          kind: 'file',
          size,
          mtime,
          author: authorByPath.get(relPath.toLowerCase()) || null,
        })
      }
    }

    return nodes
  }

  const tree = await walk(root, '', 0)
  return {
    root,
    totalEntries: count,
    truncated,
    tree,
  }
}

/**
 * 在系统资源管理器、终端或本地编辑器中打开工作区目录或具体文件。
 */
export async function openLocalTarget({
  workspacePath,
  relPath = '',
  mode = 'explorer',
}: {
  workspacePath: string
  relPath?: string
  mode?: string
}) {
  const root = path.resolve(workspacePath)
  let targetAbs = root

  if (relPath?.trim()) {
    await validateWorkspaceFile(root, relPath)
    targetAbs = resolveSafePath(root, relPath)
  }

  const windows = process.env.SystemRoot || 'C:\\Windows'
  async function launch(executable: string, args: string[], target = targetAbs, cwd = windows) {
    const child = spawn(executable, args, {
      cwd,
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: childEnv(),
    })
    try {
      await once(child, 'spawn')
    } catch {
      throw httpError(503, '无法启动本地应用，请检查安装路径。')
    }
    child.unref()
    return { ok: true, target, mode }
  }
  if (process.platform === 'darwin' || process.platform === 'linux') return openUnix()
  function openUnix() {
    const mac = process.platform === 'darwin'
    const dir = targetAbs === root ? root : path.dirname(targetAbs)
    if (mode === 'explorer')
      return mac
        ? launch('/usr/bin/open', targetAbs === root ? [root] : ['-R', targetAbs], targetAbs, '/')
        : launch('/usr/bin/xdg-open', [dir], dir, '/')
    if (mode === 'editor')
      return mac
        ? launch('/usr/bin/open', ['-a', 'Visual Studio Code', targetAbs], targetAbs, '/')
        : launch('/usr/bin/code', ['--', targetAbs], targetAbs, '/')
    if (mode === 'terminal') {
      if (mac) return launch('/usr/bin/open', ['-a', 'Terminal', dir], dir, '/')
      const program = [
        '/usr/bin/x-terminal-emulator',
        '/usr/bin/gnome-terminal',
        '/usr/bin/konsole',
        '/usr/bin/xterm',
      ].find(existsSync)
      if (!program) throw httpError(503, '未找到桌面终端。')
      return launch(program, [], dir, dir)
    }
    throw httpError(400, '不支持的本地打开方式。')
  }
  if (process.platform !== 'win32') throw httpError(400, '当前平台不支持系统资源管理器联动。')
  if (mode === 'explorer') {
    return launch(path.join(windows, 'explorer.exe'), targetAbs === root ? [root] : [`/select,${targetAbs}`])
  }
  if (mode === 'terminal') {
    const dir = targetAbs === root ? root : path.dirname(targetAbs)
    return launch(
      path.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NoExit'],
      dir,
      dir
    )
  }
  if (mode === 'editor') {
    const locations = [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
    ]
    const candidates = locations
      .filter((location): location is string => !!location)
      .map((p) => path.join(p, 'Microsoft VS Code', 'Code.exe'))
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (path.isAbsolute(dir) && path.basename(dir).toLowerCase() === 'bin')
        candidates.push(path.join(dir, '..', 'Code.exe'))
    }
    const exe = candidates.find((file) => /^[A-Z]:[\\/]/i.test(file) && existsSync(file))
    if (!exe) throw httpError(503, '找不到 VS Code，请先安装或配置其 bin 路径。')
    return launch(exe, [targetAbs])
  }

  throw httpError(400, '不支持的本地打开方式。')
}

/**
 * 调用原生文件夹选择对话框（桌面端未注入 Electron dialog 时的原生兜底）。
 */
let activePicker: Promise<string | null> | undefined
export function pickDirectoryDialogWin32() {
  if (activePicker) return activePicker
  activePicker = new Promise<string | null>((resolve, reject) => {
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = "选择猫猫 × GPT小姐共用的项目目录"',
      '$dlg.ShowNewFolderButton = $true',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
    ].join('; ')

    const mac = process.platform === 'darwin'
    const windows = process.platform === 'win32'
    if (!windows && !mac && process.platform !== 'linux') return resolve(null)
    const program = windows
      ? path.join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe'
        )
      : mac
        ? '/usr/bin/osascript'
        : '/usr/bin/zenity'
    if (!existsSync(program)) return resolve(null)
    const child = spawn(
      program,
      windows
        ? ['-NoProfile', '-STA', '-Command', psScript]
        : mac
          ? ['-e', 'POSIX path of (choose folder with prompt "选择项目目录")']
          : ['--file-selection', '--directory', '--title=选择项目目录'],
      {
        windowsHide: true,
        timeout: 120000,
        env: childEnv(),
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    )

    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.once('error', reject)
    child.once('close', (code) => {
      const picked = out.replace(/[\r\n]+$/, '')
      resolve(code === 0 && path.isAbsolute(picked) ? picked : null)
    })
  }).finally(() => {
    activePicker = undefined
  })
  return activePicker
}

const MIME_MAP: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
})

/**
 * 静态托管打包后的前端界面（frontend/dist），供桌面应用内嵌窗口零配置同源加载。
 */
export async function tryServeFrontendStatic(
  projectRoot: string,
  pathname: string,
  response: import('node:http').ServerResponse
) {
  const distRoot = path.resolve(projectRoot, 'frontend', 'dist')
  const requested = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  if (requested.includes('..') || requested.includes('\0')) {
    return false
  }

  const inside = (base: string, file: string) => {
    const rel = path.relative(base, file)
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  }
  const file = path.resolve(distRoot, requested)
  if (!inside(distRoot, file) || requested.includes('\\') || requested.includes(':')) return false
  try {
    const root = await realpath(distRoot)
    let candidate = file
    try {
      const info = await lstat(file)
      if (info.isSymbolicLink()) return false
      if (info.isDirectory()) candidate = path.join(distRoot, 'index.html')
      else if (!info.isFile()) return false
    } catch {
      if (path.extname(requested)) return false
      candidate = path.join(distRoot, 'index.html')
    }
    const resolved = await realpath(candidate)
    if (!inside(root, resolved)) return false
    const before = await lstat(resolved, { bigint: true })
    if (!before.isFile()) return false
    const handle = await open(resolved, 'r')
    let data: Buffer
    try {
      const opened = await handle.stat({ bigint: true })
      if (
        !opened.isFile() ||
        opened.dev !== before.dev ||
        opened.ino !== before.ino ||
        (await realpath(resolved)) !== resolved
      )
        return false
      data = await handle.readFile()
    } finally {
      await handle.close()
    }
    const ext = path.extname(candidate).toLowerCase()
    response.writeHead(200, {
      'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    })
    response.end(data)
    return true
  } catch {
    return false
  }
}
