import { required } from '../required.mjs'
import type { InputFields } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mjs'
import {
  readPythonLock,
  pythonToolKey,
  verifyLockedWheels,
  preparedPool,
  clonePackages,
} from './pythonLock.mjs'
import { command } from './projectProcess.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { copyFile, lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { validateWorkspaceFile } from '../handoffBuilder.mjs'
import { contains, localDirectory } from './workspace/policy.mjs'
import { sha256 } from './workspace/manifest.mjs'
import { hostTools } from './hostTools.mjs'

const run = promisify(execFile)
const windows = process.platform === 'win32'
const locks = [
  'requirements.txt',
  'requirements-test.txt',
  'requirements-tests.txt',
  'requirements/base.txt',
  'requirements/test.txt',
  'requirements/tests.txt',
  'requirements-dev.txt',
  'requirements/dev.txt',
]
const error = (code: string) => Object.assign(Error(code), { code })
const digest = (x: unknown) => sha256(JSON.stringify(x))
const maxWheel = 128 * 1024 * 1024

// Use only the interpreter's bundled pip. No project pip, startup files,
// build backend, generated command line, remote index or sdist is needed.
// Debian and Ubuntu place the same ensurepip wheels in a distribution
// directory. Accept only the isolated interpreter's own system prefix.
const bundledPip = `
import sysconfig
base=pathlib.Path(sys.base_prefix).resolve()
bundled=pathlib.Path(ensurepip.__file__).resolve().parent / "_bundled"
configured=sysconfig.get_config_var("WHEEL_PKG_DIR")
sources=[bundled]+([pathlib.Path(configured)] if configured else [])
pip=next(file for source in sources if source.is_absolute() and source.resolve().is_relative_to(base)
         for file in source.glob("pip-*.whl") if file.is_file() and not file.is_symlink())
sys.path.insert(0,str(pip))
`
const resolver = `
import ensurepip, json, pathlib, sys, venv, os
from urllib.parse import urlsplit, unquote
${bundledPip}
from pip._internal.cli.main import main
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.specifiers import SpecifierSet
def guard(event,args):
    # pip's optional Linux distribution probe handles unavailable executables
    # as OSError. Refuse it before launch, including on systems with lsb_release.
    if event=="subprocess.Popen": raise PermissionError("offline")
    if event in ("socket.connect","socket.getaddrinfo"):
        raise RuntimeError("offline")
sys.addaudithook(guard)
data=json.loads(sys.stdin.buffer.read().decode('utf-8'))
def requirement(line):
    r=Requirement(line)
    if r.url or not line[:1].isalnum() or len(line)>512: raise ValueError()
    return str(r)
try:
    lines=["pytest", *data["lines"]]
    if data["toml"] is not None:
        import tomllib
        p=tomllib.loads(data["toml"]).get("project",{})
        if "dependencies" in p.get("dynamic",[]): raise ValueError()
        if not SpecifierSet(p.get("requires-python","")).contains(".".join(map(str,sys.version_info[:3]))): raise ValueError()
        lines.extend(p.get("dependencies",[]))
        groups=p.get("optional-dependencies",{})
        for key in ("test","tests","testing"): lines.extend(groups.get(key,[]))
    if len(lines)>256: raise ValueError()
    reqs=[requirement(s) for s in lines]
except Exception:
    sys.exit(20)
args=["--isolated","--disable-pip-version-check","--no-input","--no-cache-dir","install","--dry-run",
      "--ignore-installed","--no-index","--only-binary=:all:","--find-links",data["pool"],"--report","plan.json","-q"]
if main(args+reqs): sys.exit(21)
names=[]
for item in json.loads(pathlib.Path("plan.json").read_text("utf8"))["install"]:
    url=urlsplit(item["download_info"]["url"])
    if url.scheme!="file" or url.netloc or item.get("is_direct"): sys.exit(21)
    names.append(pathlib.PurePosixPath(unquote(url.path)).name)
print(json.dumps(dict(names=sorted(names),version=sys.version.split()[0])))
`
const install = `
import sys, ensurepip, pathlib, json
assert sys.prefix!=sys.base_prefix and sys.flags.isolated
${bundledPip}
from pip._internal.cli.main import main
args=["--isolated","--disable-pip-version-check","--no-input","--no-cache-dir"]
files=json.load(sys.stdin)
if main(args+["install","--no-index","--no-deps","--only-binary=:all:","--no-compile","-q",*files]): sys.exit(1)
`
const check = `
import sys, ensurepip, pathlib, pytest
assert sys.prefix!=sys.base_prefix and sys.flags.isolated
assert pathlib.Path(pytest.__file__).resolve().is_relative_to(pathlib.Path(sys.prefix).resolve())
${bundledPip}
from pip._internal.cli.main import main
sys.exit(main(["--isolated","--disable-pip-version-check","--no-input","--no-cache-dir","check"]))
`

export function cleanEnv(cwd: string, bin?: string) {
  const { SystemRoot, WINDIR } = process.env
  return {
    SystemRoot,
    WINDIR,
    PATH: [
      bin,
      ...(windows ? [path.join(required(SystemRoot, 'SystemRoot'), 'System32')] : ['/usr/bin', '/bin']),
    ]
      .filter(Boolean)
      .join(path.delimiter),
    TEMP: cwd,
    TMP: cwd,
    TMPDIR: cwd,
    HOME: cwd,
    USERPROFILE: cwd,
    APPDATA: cwd,
    LOCALAPPDATA: cwd,
    PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONNOUSERSITE: '1',
    PIP_CONFIG_FILE: windows ? 'nul' : '/dev/null',
    PIP_NO_INDEX: '1',
    ...(bin && { VIRTUAL_ENV: path.dirname(bin) }),
  }
}

async function invoke(
  exe: string,
  args: string[],
  cwd: string,
  signal: AbortSignal | undefined,
  input?: object | null,
  bin?: string
) {
  const job = run(exe, ['-X', 'utf8', ...args], {
    windowsHide: true,
    cwd,
    env: cleanEnv(cwd, bin),
    timeout: 60000,
    signal,
    maxBuffer: 256 * 1024,
  })
  job.child.stdin?.on('error', () => {}).end(JSON.stringify(input))
  try {
    return (await job).stdout.trim()
  } catch (e) {
    signal?.throwIfAborted()
    throw error(
      errorInfo(e).code === 20
        ? 'PYTEST_REQUIREMENTS'
        : errorInfo(e).code === 21
          ? 'PYTEST_RESOLVE'
          : 'PYTEST_TOOLCHAIN'
    )
  }
}

async function privateDir(root: string) {
  const base = await localDirectory(tmpdir())
  if (contains(await localDirectory(root), base)) throw error('PYTEST_STORAGE')
  const dir = await mkdtemp(path.join(base, 'neko-py-'))
  const id = (await lstat(dir, { bigint: true })).ino
  return {
    dir,
    async dispose() {
      const st = await lstat(dir, { bigint: true }).catch(() => null)
      if (st?.isDirectory() && st.ino === id && (await localDirectory(dir)) === dir)
        await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 180 })
    },
  }
}

export async function manifests(root: string, options?: Parameters<typeof validateWorkspaceFile>[2]) {
  const hashes: Record<string, string> = {},
    lines = []
  let toml = null
  for (const name of ['pyproject.toml', ...locks]) {
    if (/dev\.txt$/.test(name) && Object.keys(hashes).some((f) => /tests?\.txt$/.test(f))) continue
    const found = await lstat(path.join(root, name)).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (!found) continue
    if (!found.isFile() || found.size > 256 * 1024) throw error('PYTEST_REQUIREMENTS')
    const { absolute } = await validateWorkspaceFile(root, name, options)
    const bytes = await readFile(absolute)
    hashes[name] = sha256(bytes)
    const source = new TextDecoder('utf8', { fatal: true }).decode(bytes)
    if (name === 'pyproject.toml') {
      toml = source
      continue
    }
    for (const row of source.split(/\r?\n/)) {
      const item = row.replace(/(?:^|\s)#.*$/, '').trim()
      if (!item) continue
      if (!/^[A-Za-z0-9]/.test(item) || /[^\x20-\uffff]|[@\\/:$]/.test(item))
        throw error('PYTEST_REQUIREMENTS')
      lines.push(item)
    }
  }
  return { hashes, lines, toml }
}

async function poolFor(root: string, dir: string) {
  const pool = await localDirectory(dir).catch(() => null)
  if (!pool || contains(await localDirectory(root), pool) || contains(pool, await localDirectory(root)))
    throw error('PYTEST_WHEELS')
  return pool
}
async function inspectWheel(pool: string, name: string, dest?: string) {
  if (!/^[a-zA-Z0-9_][\w.+!-]{1,240}\.whl$/.test(name)) throw error('PYTEST_WHEELS')
  const file = path.join(pool, name)
  const st = await lstat(file)
  if (!st.isFile() || st.size > maxWheel) throw error('PYTEST_WHEELS')
  if (dest) await copyFile(file, dest)
  return { name, size: st.size, sha256: sha256(await readFile(dest ?? file)) }
}

export async function pythonPlan({
  root,
  options = {},
  pythonExecutable,
  pythonWheels,
  signal = undefined,
}: {
  root: string
  options?: InputFields
  pythonExecutable?: string
  pythonWheels?: string
  signal?: AbortSignal
}) {
  const exe = hostTools(root).regular(pythonExecutable ?? '')
  if (!exe) throw error('PYTEST_TOOLCHAIN')
  const source = await poolFor(root, pythonWheels ?? '')
  const { hashes, lines, toml } = await manifests(root, options)
  const lock = await readPythonLock(root, options)
  const tool = lock && (await pythonToolKey(root, exe, lock, hashes))
  let prepared: string | undefined, cacheDigest: string | undefined
  if (lock) {
    hashes[lock.file] = lock.sha256
    lines.push(...lock.packages.map((p) => `${p.name}==${p.version}`))
    prepared = await preparedPool(source, required(tool, 'tool').fingerprint)
    if (prepared) {
      const receipt = JSON.parse(await readFile(path.join(prepared, 'prepared.json'), 'utf8'))
      if (receipt.key !== required(tool, 'tool').fingerprint || !/^[0-9a-f]{64}$/.test(receipt.cacheDigest))
        throw error('PYTEST_CHANGED')
      cacheDigest = receipt.cacheDigest
    }
  }
  const pool = prepared ?? source
  const scratch = await privateDir(root)
  try {
    const result = await invoke(exe, ['-I', '-S', '-B', '-c', resolver], scratch.dir, signal, {
      pool,
      lines,
      toml,
    })
    const { version, names } = JSON.parse(required(result.split('\n').at(-1), 'resolver result'))
    if (
      typeof version !== 'string' ||
      !Array.isArray(names) ||
      names.some((name) => typeof name !== 'string')
    )
      throw error('PYTEST_RESOLVE')
    if (!names.length || names.length > 256) throw error('PYTEST_RESOLVE')
    const wheels = []
    let bytes = 0
    for (const name of names) {
      signal?.throwIfAborted()
      const item = await inspectWheel(pool, name)
      bytes += item.size
      if (bytes > 512 * 1024 * 1024) throw error('PYTEST_WHEELS')
      wheels.push(item)
    }
    verifyLockedWheels(lock, wheels)
    const contract = {
      version,
      hashes,
      wheels,
      ...(lock && { engine: required(tool, 'tool').kind, lockKey: required(tool, 'tool').fingerprint }),
      ...(cacheDigest && { cacheDigest }),
    }
    return { ...contract, hash: digest(contract) }
  } finally {
    await scratch.dispose()
  }
}

export type PythonPlan = Awaited<ReturnType<typeof pythonPlan>>
export async function preparePython({
  root,
  pythonExecutable,
  pythonWheels,
  signal = undefined,
  plan,
}: {
  root: string
  pythonExecutable?: string
  pythonWheels?: string
  signal?: AbortSignal
  plan: PythonPlan
}) {
  const exe = hostTools(root).regular(pythonExecutable ?? '')
  const source = await poolFor(root, pythonWheels ?? '')
  let prepared: string | undefined, uv: string | undefined
  if (plan.lockKey) {
    const lock = await readPythonLock(root)
    if (!exe || !lock || plan.hashes[lock.file] !== lock.sha256) throw error('PYTEST_CHANGED')
    const { hashes } = await manifests(root)
    const info = await pythonToolKey(root, exe, lock, hashes)
    if (info.fingerprint !== plan.lockKey) throw error('PYTEST_CHANGED')
    verifyLockedWheels(lock, plan.wheels)
    uv = info.tool ?? undefined
    if (plan.cacheDigest) {
      prepared = await preparedPool(source, plan.lockKey)
      if (!prepared) throw error('PYTEST_CHANGED')
    }
  }
  const pool = prepared ?? source
  const scratch = await privateDir(root)
  const { dir } = scratch
  try {
    const { hash, ...contract } = plan
    if (!exe || digest(contract) !== hash) throw error('PYTEST_CHANGED')
    const files = []
    for (const wheel of plan.wheels) {
      signal?.throwIfAborted()
      const file = path.join(dir, wheel.name)
      const copy = await inspectWheel(pool, wheel.name, file)
      if (copy.sha256 !== wheel.sha256 || copy.size !== wheel.size) throw error('PYTEST_CHANGED')
      files.push(file)
    }
    const location = path.join(dir, 'env')
    const bin = path.join(location, windows ? 'Scripts' : 'bin')
    const python = path.join(bin, windows ? 'python.exe' : 'python')
    async function offline(args: string[]) {
      const r = await command(
        required(uv, 'uv'),
        [...args, '--no-config', '--offline', '--no-python-downloads', '--no-cache'],
        {
          cwd: dir,
          signal,
          timeout: 60000,
          env: cleanEnv(dir),
          limit: 512 * 1024,
        }
      )
      if (r.exitCode !== 0) throw error('PYTEST_TOOLCHAIN')
    }
    if (uv) await offline(['venv', '--python', exe, location])
    else await invoke(exe, ['-I', '-S', '-B', '-m', 'venv', '--without-pip', location], dir, signal)
    const reused = await clonePackages(prepared, location, plan)
    if (!reused) {
      if (uv)
        await offline([
          'pip',
          'install',
          '--python',
          python,
          '--no-index',
          '--no-deps',
          '--no-build',
          '--link-mode',
          'copy',
          ...files,
        ])
      else await invoke(python, ['-I', '-B', '-c', install], dir, signal, files, bin)
    }
    await invoke(python, ['-I', '-B', '-c', check], dir, signal, null, bin)
    const env = cleanEnv(dir, bin)
    // Some suites use POSIX utilities in subprocesses. Only expose the
    // system tools from the host's Git installation, never project PATH.
    const tools = hostTools(root)
    const git = windows && tools.find('git')
    const bash = git && tools.regular(path.resolve(path.dirname(git), '../usr/bin/bash.exe'))
    if (bash) env.PATH += path.delimiter + path.dirname(bash)
    return { ...scratch, python, env, reused }
  } catch (e) {
    await scratch.dispose()
    throw e
  }
}
