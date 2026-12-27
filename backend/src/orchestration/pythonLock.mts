import { required } from '../required.mts'
import type { InputFields } from '../contracts.mjs'
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { parseToml, command, problem } from './projectProcess.mts'
import { sha256 } from './workspace/manifest.mts'
import { localDirectory, contains } from './workspace/policy.mts'
import { hostTools } from './hostTools.mts'
import { validateWorkspaceFile } from '../handoffBuilder.mts'

const requireLock = (ok: boolean) => {
  if (!ok) throw problem('PYTEST_REQUIREMENTS')
}
const hash = (data: unknown) => sha256(JSON.stringify(data))
const win = process.platform === 'win32'
const normalize = (s: string) => s.toLowerCase().replace(/[-_.]+/g, '-')
const active = new Map()
const registry = 'https://pypi.org/simple'
const validFile = (name: string) => /^[a-zA-Z0-9_][\w.+!-]{1,240}\.whl$/.test(name)

export function lockedPackages(file: string, source: string) {
  const uv = file === 'uv.lock',
    packages = parseToml(source).package,
    rows = [],
    names = new Set()
  requireLock(Array.isArray(packages) && packages.length > 0 && packages.length <= 256)
  for (const pkg of packages) {
    if (uv && (pkg.source?.editable === '.' || pkg.source?.virtual === '.')) continue
    requireLock(uv ? pkg.source?.registry?.replace(/\/$/, '') === registry : !pkg.source)
    requireLock(/^[a-zA-Z0-9][\w.-]{0,95}$/.test(pkg.name) && /^[0-9][\w.+!-]{0,79}$/.test(pkg.version))
    const key = normalize(pkg.name)
    requireLock(!names.has(key))
    names.add(key)
    const wheels = []
    for (const asset of (uv ? pkg.wheels : pkg.files) ?? []) {
      const url = uv ? new URL(asset.url) : null
      if (url) requireLock(url.origin === 'https://files.pythonhosted.org' && !url.username && !url.password)
      const name = url ? decodeURIComponent(url.pathname.split('/').at(-1) ?? '') : asset.file
      if (!name.endsWith('.whl')) continue
      requireLock(
        validFile(name) &&
          normalize(name.split('-')[0]) === key &&
          name.split('-')[1] === pkg.version &&
          /^sha256:[0-9a-f]{64}$/.test(asset.hash)
      )
      wheels.push({ name, sha256: asset.hash.slice(7) })
    }
    requireLock(wheels.length > 0 && wheels.length <= 512)
    rows.push({ name: key, version: pkg.version, wheels })
  }
  requireLock(names.has('pytest'))
  return rows
}

export async function readPythonLock(root: string, options = {}) {
  let lock: { file: string; sha256: string; packages: ReturnType<typeof lockedPackages> } | undefined
  for (const file of ['uv.lock', 'poetry.lock']) {
    const stat = await lstat(path.join(root, file)).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (!stat) continue
    requireLock(!lock && stat.isFile() && stat.size <= 4 * 1024 * 1024)
    const { absolute } = await validateWorkspaceFile(root, file, options)
    const raw = await readFile(absolute)
    try {
      lock = { file, sha256: sha256(raw), packages: lockedPackages(file, raw.toString('utf8')) }
    } catch {
      throw problem('PYTEST_REQUIREMENTS')
    }
  }
  return lock
}
export function verifyLockedWheels(
  lock: { packages: { name: string; wheels: { name: string; sha256: string }[] }[] } | null | undefined,
  wheels: { name: string; sha256: string }[]
) {
  if (!lock) return
  for (const wheel of wheels)
    requireLock(
      lock.packages.some((pkg: { wheels: { name: string; sha256: unknown }[] }) =>
        pkg.wheels.some(
          (w: { name: string; sha256: unknown }) => w.name === wheel.name && w.sha256 === wheel.sha256
        )
      )
    )
  for (const pkg of lock.packages)
    requireLock(wheels.some((w: { name: string }) => normalize(w.name.split('-')[0]) === pkg.name))
}
async function directories(pool: string) {
  const base = path.join(pool, '.neko-prepared')
  await mkdir(base, { recursive: true, mode: 0o700 })
  if ((await localDirectory(base)) !== base || !contains(pool, base)) throw problem('PYTEST_STORAGE')
  return base
}
export async function preparedPool(pool: string, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw problem('PYTEST_CHANGED')
  const dir = path.join(pool, '.neko-prepared', key)
  if (!(await lstat(dir).catch(() => null))) return
  if ((await localDirectory(dir)) !== dir || !contains(pool, dir)) throw problem('PYTEST_STORAGE')
  return dir
}
export async function pythonToolKey(root: string, exe: string, lock: { sha256: unknown }, hashes: unknown) {
  const uv = process.env.NEKO_UV_EXECUTABLE
  const tool = uv ? hostTools(root).regular(uv) : null
  if (uv && !tool) throw problem('PYTEST_TOOLCHAIN')
  const kind = tool ? 'uv' : 'venv'
  const fingerprint = hash([
    process.platform,
    process.arch,
    exe,
    sha256(await readFile(exe)),
    kind,
    tool && sha256(await readFile(tool)),
    lock.sha256,
    hashes,
  ])
  return { kind, fingerprint, tool }
}

async function library(root: string, version: string) {
  return path.join(
    root,
    win ? 'Lib' : 'lib',
    ...(win ? [] : [`python${version.split('.').slice(0, 2).join('.')}`]),
    'site-packages'
  )
}
async function siteDigest(dir: string) {
  const list = [],
    queue = ['']
  let bytes = 0
  for (const parent of queue)
    for (const name of (await readdir(path.join(dir, parent))).sort()) {
      const rel = path.join(parent, name),
        file = path.join(dir, rel),
        st = await lstat(file)
      bytes += st.size
      if (queue.length + list.length > 16000 || st.isSymbolicLink() || bytes > 512 * 1024 * 1024)
        throw problem('PYTEST_STORAGE')
      if (st.isDirectory()) queue.push(rel)
      else if (st.isFile()) list.push([rel, sha256(await readFile(file))])
      else throw problem('PYTEST_STORAGE')
    }
  return hash(list)
}
export async function clonePackages(
  prepared: string | undefined,
  location: string,
  plan: { cacheDigest?: string; version: string }
) {
  if (!prepared || !plan.cacheDigest) return false
  const source = path.join(prepared, 'site')
  if ((await localDirectory(source)) !== source || (await siteDigest(source)) !== plan.cacheDigest)
    throw problem('PYTEST_CHANGED')
  const dest = await library(location, plan.version)
  await cp(source, dest, { recursive: true, force: true })
  if ((await siteDigest(dest)) !== plan.cacheDigest) throw problem('PYTEST_CHANGED')
  return true
}
export async function prepareLockedPython(
  {
    root,
    pythonWheels,
    pythonExecutable,
    options = {},
    env,
    signal,
  }: {
    root: string
    pythonWheels?: string
    pythonExecutable?: string
    options?: InputFields
    env: NodeJS.ProcessEnv
    signal?: AbortSignal
  },
  request: { confirmed?: boolean; digest?: string; online?: boolean } = {}
) {
  const { pythonPlan, preparePython, manifests, cleanEnv } = await import('./pythonEnv.mts')
  const lock = await readPythonLock(root, options)
  if (!lock) throw Error('需要带 wheel 哈希的 uv.lock 或 poetry.lock，并锁定 pytest。')
  const exe = hostTools(root).regular(pythonExecutable ?? ''),
    pool = await localDirectory(required(pythonWheels, 'pythonWheels'))
  const base = await localDirectory(root)
  if (!exe || contains(base, pool) || contains(pool, base)) throw problem('PYTEST_STORAGE')
  const { hashes } = await manifests(root, options)
  const { kind, fingerprint: key } = await pythonToolKey(root, exe, lock, hashes)
  const existing = await preparedPool(pool, key)
  const preview = {
    file: lock.file,
    digest: key,
    engine: kind,
    source: registry,
    online: env.NEKO_PYTHON_ONLINE === '1',
    packages: lock.packages.map((p) => `${p.name}==${p.version}`),
    prepared: !!existing,
  }
  if (!request.confirmed) return preview
  if (request.digest !== key || (request.online && !preview.online))
    throw Error('锁文件、工具链或下载授权已变化，请重新预览。')
  if (existing) {
    const plan = await pythonPlan({ root, pythonExecutable, pythonWheels, options, signal })
    if (!plan.cacheDigest || (await siteDigest(path.join(existing, 'site'))) !== plan.cacheDigest)
      throw problem('PYTEST_CHANGED')
    return { ...preview, reused: true }
  }
  const parent = await directories(pool),
    target = path.join(parent, key)
  if (active.has(target)) return active.get(target)
  async function install() {
    const staging = await mkdtemp(path.join(parent, 'stage-'))
    let built: Awaited<ReturnType<typeof preparePython>> | undefined
    try {
      const missing = []
      for (const pkg of required(lock, 'lock').packages) {
        let copied = false
        for (const w of pkg.wheels) {
          const local = path.join(pool, w.name)
          const st = await lstat(local).catch(() => null)
          if (!st) continue
          if (!st.isFile() || st.size > 128 * 1024 * 1024 || sha256(await readFile(local)) !== w.sha256)
            throw problem('PYTEST_CHANGED')
          await copyFile(local, path.join(staging, w.name))
          copied = true
        }
        if (!copied)
          missing.push(
            `${pkg.name}==${pkg.version} ${pkg.wheels.map((w) => `--hash=sha256:${w.sha256}`).join(' ')}`
          )
      }
      if (missing.length) {
        if (!request.online) throw Error('本地 wheel 不完整，请补齐或单独授权下载。')
        const requirements = path.join(staging, 'locked.txt')
        await writeFile(requirements, missing.join('\n'), { flag: 'wx' })
        const job = await command(
          required(exe, 'python'),
          [
            '-I',
            '-B',
            '-m',
            'pip',
            '--isolated',
            '--disable-pip-version-check',
            '--no-input',
            '--no-cache-dir',
            'download',
            '--index-url',
            registry,
            '--require-hashes',
            '--no-deps',
            '--only-binary=:all:',
            '--dest',
            staging,
            '-r',
            requirements,
          ],
          {
            cwd: staging,
            env: { ...cleanEnv(staging), PIP_NO_INDEX: '0' },
            signal,
            timeout: 180000,
            limit: 1024 * 1024,
          }
        )
        if (job.exitCode !== 0) throw Error('在线下载或锁文件校验失败，未替换现有环境。')
      }
      const ctx = { root, pythonExecutable, pythonWheels: staging, options, signal }
      const plan = await pythonPlan(ctx)
      if (plan.lockKey !== key) throw problem('PYTEST_CHANGED')
      built = await preparePython({ ...ctx, plan })
      const source = await library(path.join(built.dir, 'env'), plan.version)
      const dest = path.join(staging, 'site')
      await cp(source, dest, { recursive: true })
      const cacheDigest = await siteDigest(dest)
      await writeFile(
        path.join(staging, 'prepared.json'),
        JSON.stringify({ key, cacheDigest, wheels: plan.wheels }),
        { flag: 'wx' }
      )
      if ((await readPythonLock(root, options))?.sha256 !== required(lock, 'lock').sha256)
        throw problem('PYTEST_CHANGED')
      await rename(staging, target)
      return { ...preview, prepared: true, reused: false }
    } finally {
      await built?.dispose()
      await rm(staging, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  const work = install().finally(() => active.delete(target))
  active.set(target, work)
  return work
}
