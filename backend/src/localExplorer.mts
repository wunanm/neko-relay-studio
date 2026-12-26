import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveSafePath, validateWorkspaceFile } from './handoffBuilder.mjs'
import { childEnv } from './runtimeSafety.mjs'
import { httpError } from './store.mjs'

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
  artifacts: { path?: string; author?: string }[] = []
) {
  const root = path.resolve(workspacePath)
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
        IGNORED_NAMES.has(entry.name.toLowerCase()) ||
        entry.name.startsWith('.relay-write-')
      ) {
        continue
      }

      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      const fullPath = path.join(currentDir, entry.name)

      if (entry.isDirectory()) {
        count += 1
        const children = await walk(fullPath, relPath, depth + 1)
        nodes.push({
          name: entry.name,
          path: relPath,
          kind: 'dir',
          children,
        })
      } else if (entry.isFile()) {
        count += 1
        let size = 0
        let mtime = null
        try {
          const info = await lstat(fullPath)
          size = info.size
          mtime = info.mtime.toISOString()
        } catch {
          // ignore stat race
        }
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
 * 在 Windows 资源管理器、终端或本地编辑器中打开工作区目录或具体文件。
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
  if (process.platform !== 'win32') {
    throw httpError(400, '当前仅在 Windows 桌面环境下支持系统资源管理器联动。')
  }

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
 * 调用原生 Windows 文件夹选择对话框（桌面端未注入 Electron dialog 时的原生兜底）。
 */
let activePicker: Promise<string | null> | undefined
export function pickDirectoryDialogWin32() {
  if (activePicker) return activePicker
  activePicker = new Promise<string | null>((resolve, reject) => {
    if (process.platform !== 'win32') {
      resolve(null)
      return
    }

    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = "选择猫猫 × GPT小姐共用的项目目录"',
      '$dlg.ShowNewFolderButton = $true',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
    ].join('; ')

    const child = spawn(
      path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      ),
      ['-NoProfile', '-STA', '-Command', psScript],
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
    child.once('close', () => {
      const picked = out.trim()
      resolve(picked || null)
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

  let candidate = path.resolve(distRoot, requested)
  if (!candidate.toLowerCase().startsWith(distRoot.toLowerCase() + path.sep)) {
    return false
  }

  try {
    const info = await lstat(candidate)
    if (!info.isFile()) {
      candidate = path.join(distRoot, 'index.html')
    }
  } catch {
    if (path.extname(requested)) {
      return false
    }
    candidate = path.join(distRoot, 'index.html')
  }

  try {
    const data = await readFile(candidate)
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
