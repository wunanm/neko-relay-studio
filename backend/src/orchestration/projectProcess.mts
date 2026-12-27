import { required } from '../required.mts'
import { spawn, execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { contains, localDirectory } from './workspace/policy.mts'

const windows = process.platform === 'win32'
const requireBackend = createRequire(import.meta.url)
export const parseToml = (text: string) => requireBackend('smol-toml').parse(text)
export const problem = (code: string) => Object.assign(Error(code), { code })

// Trusted host configuration only. Never run a rustup proxy in a project:
// the checkout may supply rust-toolchain.toml or trigger an installation.
type Tools = Pick<ReturnType<typeof import('./hostTools.mts').hostTools>, 'regular' | 'find'>
export function locateTool(tools: Tools, name: string) {
  const configured = process.env[`NEKO_${name.toUpperCase()}_EXECUTABLE`]
  return configured ? tools.regular(configured) : tools.find(name)
}

async function executable(tools: Tools, name: string) {
  const file = locateTool(tools, name)
  if (!file || name === 'go') return file
  const proxy = path.join(path.dirname(file), windows ? 'rustup.exe' : 'rustup')
  if (!tools.regular(proxy) && !/^rustup(\.exe)?$/i.test(path.basename(file))) return file
  const home = process.env.RUSTUP_HOME || path.join(homedir(), '.rustup')
  const settings = tools.regular(path.join(home, 'settings.toml'), false)
  if (!settings || (await lstat(settings)).size > 256 * 1024) return
  const toolchain = parseToml(await readFile(settings, 'utf8')).default_toolchain
  if (!/^[\w][\w.-]{0,127}$/.test(toolchain ?? '')) return
  return tools.regular(path.join(home, 'toolchains', toolchain, 'bin', name + (windows ? '.exe' : '')))
}

export async function binaries(tools: Tools, id: string, signal: AbortSignal) {
  const files: Record<string, string> = {},
    digests: Record<string, string> = {}
  for (const name of id === 'go' ? ['go'] : ['cargo', 'rustc', 'rustdoc']) {
    const file = await executable(tools, name)
    if (!file) throw problem(id === 'go' ? 'GO_UNAVAILABLE' : 'RUST_UNAVAILABLE')
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk)
    files[name] = file
    digests[name] = hash.digest('hex')
  }
  return { files, digests }
}

export async function scratchSpace(root: string) {
  const temp = await localDirectory(tmpdir())
  if (contains(await localDirectory(root), temp)) throw problem('TEST_STORAGE')
  const dir = await mkdtemp(path.join(temp, 'neko-check-'))
  const inode = (await lstat(dir, { bigint: true })).ino
  return {
    dir,
    async dispose() {
      const st = await lstat(dir, { bigint: true }).catch(() => null)
      if (st?.isDirectory() && st.ino === inode && (await localDirectory(dir)) === dir)
        await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
    },
  }
}

export function toolEnv(dir: string, files: Record<string, string> = {}) {
  const { SystemRoot, WINDIR } = process.env
  const dirs = [...new Set(Object.values(files).map((f) => path.dirname(f)))]
  if (windows) dirs.push(path.join(required(SystemRoot, 'SystemRoot'), 'System32'))
  else dirs.push('/usr/bin', '/bin')
  return {
    PATH: dirs.join(path.delimiter),
    SystemRoot,
    WINDIR,
    TEMP: dir,
    TMP: dir,
    TMPDIR: dir,
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    CI: 'true',
    NO_COLOR: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...(files.go && {
      GOENV: 'off',
      GOWORK: 'off',
      GOTOOLCHAIN: 'local',
      GOPROXY: 'off',
      GOSUMDB: 'off',
      GOVCS: '*:off',
      GOPATH: path.join(dir, 'path'),
      GOMODCACHE: path.join(dir, 'mod'),
      GOCACHE: path.join(dir, 'cache'),
      GOTMPDIR: dir,
      CGO_ENABLED: '0',
      GOMAXPROCS: '2',
      GOFLAGS: '',
      GOTELEMETRY: 'off',
    }),
    ...(files.rustc && {
      RUSTC: files.rustc,
      RUSTDOC: files.rustdoc,
      CARGO_HOME: path.join(dir, 'cargo'),
      CARGO_TARGET_DIR: path.join(dir, 'target'),
      CARGO_NET_OFFLINE: 'true',
      CARGO_INCREMENTAL: '0',
      CARGO_TERM_COLOR: 'never',
      CARGO_BUILD_JOBS: '2',
      RUSTUP_AUTO_INSTALL: '0',
    }),
  }
}

// The caller supplies a fixed executable and argument list. Abort the entire
// compiler/test process tree and await pipe closure before disposing its cwd.

export async function command(
  exe: string,
  args: string[],
  {
    cwd,
    env,
    signal,
    timeout = 180000,
    limit = 12 * 1024 * 1024,
    input,
    onSpawn,
    onClose,
  }: {
    cwd: string
    env?: NodeJS.ProcessEnv
    signal?: AbortSignal
    timeout?: number
    limit?: number
    input?: string | Buffer
    onSpawn?: () => void
    onClose?: (receipt: { code: number | null; signal: NodeJS.Signals | null }) => void
  }
) {
  signal?.throwIfAborted()
  const child = spawn(exe, args, {
    cwd,
    env,
    windowsHide: true,
    shell: false,
    detached: !windows,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
  const done = new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', () => {
      onSpawn?.()
      if (input !== undefined) required(child.stdin, 'child.stdin').end(input)
    })
    child.stdin?.on('error', () => {}) // Closing stdin is normal on cancellation or preflight refusal.
    child.once('close', (code, signal) => {
      onClose?.({ code, signal })
      resolve(code ?? -1)
    })
  })
  const expiry = AbortSignal.timeout(timeout)
  const overflow = new AbortController()
  const cancel = AbortSignal.any([expiry, overflow.signal, ...(signal ? [signal] : [])])
  let bytes = 0
  const capture = (stream: import('node:stream').Readable) => {
    const chunks: Buffer[] = []
    stream.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes <= limit) chunks.push(chunk)
      else overflow.abort(problem('TEST_OUTPUT_LIMIT'))
    })
    return () => Buffer.concat(chunks).toString('utf8')
  }
  const stdout = capture(required(child.stdout, 'child.stdout')),
    stderr = capture(required(child.stderr, 'child.stderr'))
  const stop = () => {
    // A grandchild can keep inherited handles open after the runner exits.
    // Never let that prevent an aborted check from releasing its workspace.
    required(child.stdout, 'child.stdout').destroy()
    required(child.stderr, 'child.stderr').destroy()
    if (!child.pid || child.exitCode !== null) return
    if (windows)
      execFile(
        path.join(required(process.env.SystemRoot, 'SystemRoot'), 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 6000 },
        () => {
          if (child.exitCode === null) child.kill('SIGKILL')
        }
      )
    else
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
  }
  cancel.addEventListener('abort', stop, { once: true })
  if (cancel.aborted) stop()
  try {
    const exitCode = await done
    cancel.throwIfAborted()
    return { exitCode, stdout: stdout(), stderr: stderr() }
  } finally {
    cancel.removeEventListener('abort', stop)
  }
}
