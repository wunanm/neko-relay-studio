import { execFile } from 'node:child_process'
import { realpathSync, statSync, accessSync, constants } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { contains } from './workspace/policy.mts'

const windows = process.platform === 'win32'
const run = promisify(execFile)

// The host controls PATH. Never search the caller's cwd, project, .bin or
// virtual environment for an executable to run before project approval.
export function hostTools(root: string) {
  const base = realpathSync(root)
  const trusted = (file: string) => {
    try {
      if (!path.isAbsolute(file) || /^[/\\]{2}/.test(file)) return
      const actual = realpathSync(file)
      if (contains(base, actual) || contains(base, path.resolve(file)) || /^[/\\]{2}/.test(actual)) return
      return actual
    } catch {
      return
    }
  }
  const regular = (file: string, executable = true) => {
    const found = trusted(file)
    try {
      if (!found || !statSync(found).isFile()) return
      if (executable) accessSync(found, constants.X_OK)
      return found
    } catch {
      return
    }
  }
  const paths = (process.env.PATH ?? '').split(path.delimiter).map((s) => s.replace(/^"|"$/g, ''))
  const hostDirs = [
    ...new Set(
      paths
        .map(trusted)
        .filter((s): s is string => !!s && !/(?:^|[/\\])(?:node_modules|\.venv|venv)(?:[/\\]|$)/i.test(s))
    ),
  ]
  const embedded = process.versions.electron ? undefined : trusted(path.dirname(process.execPath))
  const dirs = embedded ? [...new Set([embedded, ...hostDirs])] : hostDirs
  function find(name: string, shell = false) {
    if (!/^[\w][\w.-]{0,90}$/.test(name)) return
    const names =
      windows && !/\.(exe|com|cmd|bat)$/i.test(name)
        ? (shell ? ['.exe', '.com', '.cmd', '.bat'] : ['.exe']).map((ext) => name + ext)
        : [name]
    for (const dir of name === 'node' || shell ? dirs : hostDirs)
      for (const item of names) {
        const file = regular(path.join(dir, item))
        if (file) return file
      }
  }
  function live() {
    const node = find('node')
    let npm: string | undefined
    const candidates = [
      'node_modules/npm/bin/npm-cli.js',
      '../lib/node_modules/npm/bin/npm-cli.js',
      ...(windows ? [] : ['npm']),
    ]
    for (const dir of dirs) {
      for (const item of candidates) {
        const file = regular(path.join(dir, item), false)
        if (file) {
          npm = file
          break
        }
      }
      if (npm) break
    }
    return { node, npm, pwsh: windows ? find('pwsh') : undefined, path: dirs.join(path.delimiter) }
  }
  return { live, find, regular, path: dirs.join(path.delimiter) }
}

// No shell, model arguments, project config, inherited credentials or raw
// interpreter output in the report. Temporary caches die with the probe.
export async function probe(
  exe: string,
  args: string[],
  tools: { path: string },
  signal: AbortSignal,
  embedded = false,
  input?: unknown
) {
  if (!exe) return
  signal?.throwIfAborted()
  const cwd = await mkdtemp(path.join(tmpdir(), 'neko-probe-'))
  try {
    const env = {
      PATH: tools.path,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: cwd,
      TMP: cwd,
      TMPDIR: cwd,
      HOME: cwd,
      USERPROFILE: cwd,
      APPDATA: cwd,
      LOCALAPPDATA: cwd,
      npm_config_cache: path.join(cwd, 'cache'),
      npm_config_offline: 'true',
      npm_config_update_notifier: 'false',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      ...(embedded && { ELECTRON_RUN_AS_NODE: '1' }),
    }
    const child = run(exe, args, { env, cwd, windowsHide: true, signal, timeout: 8000, maxBuffer: 32768 })
    child.child.stdin?.on('error', () => {}).end(input)
    const { stdout } = await child
    return stdout.trim()
  } catch {
    signal?.throwIfAborted()
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 })
  }
}
