import { execFile } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { installedPool } from './nativeBinding.mts'
import { promisify } from 'node:util'
import { required } from '../../required.mts'
import { errorInfo } from '../../errorInfo.mts'
import type { GitPool } from './gitPool.mts'
import {
  changed,
  contentHash,
  resolvePolicy,
  scanManifest,
  type ScanOptions,
  type TreeFile,
} from './manifest.mts'
import { checkName, contains, exclusion, fail, limits, localDirectory } from './policy.mts'

const helper = installedPool()
export const canUseNativePool = helper !== null
const run = promisify(execFile)

export function trustedPoolCommand() {
  if (!helper) fail('NATIVE_WORKSPACE_MISSING', '未安装原生工作区组件。')
  helper.assertCurrent()
  return helper.file
}

async function invoke(args: string[], input: (Buffer | string)[], signal?: AbortSignal) {
  signal?.throwIfAborted()
  const file = trustedPoolCommand()
  const child = run(file, args, {
    env: {
      LC_ALL: 'C',
      ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }),
    },
    cwd: path.dirname(file),
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
    signal,
    windowsHide: true,
  })
  const write = pipeline(input, required(child.child.stdin, 'native stdin'), { signal })
  const [processResult, sent] = await Promise.allSettled([child, write])
  signal?.throwIfAborted()
  if (processResult.status === 'rejected') throw processResult.reason
  if (sent.status === 'rejected') throw sent.reason
  return processResult.value.stdout
}

// Resolve exclusions in the same policy as scanManifest before any native
// content read. Nonregular entries or unsupported name encodings take the
// established path. Never enumerate an excluded directory.
async function plan(
  root: string,
  authorization: Awaited<ReturnType<typeof resolvePolicy>>,
  signal: AbortSignal | undefined,
  beforeRead: boolean
) {
  const fresh = new Map<string, bigint>()
  const files: string[] = []
  const excluded: { path: string; reason: string }[] = []
  let seen = 0
  let simple = true
  let lastYield = performance.now()
  async function listDirectory(dir: string) {
    signal?.throwIfAborted()
    const folder = dir ? path.join(root, dir) : root
    if (performance.now() - lastYield >= 5) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      signal?.throwIfAborted()
      lastYield = performance.now()
    }
    if (realpathSync.native(folder) !== folder) changed()
    // On Windows even a short shared read can interfere with an editor's
    // replace-by-rename. Let a burst of saves settle before opening files.
    // This hint never substitutes for the two independent content passes.
    if (beforeRead && process.platform === 'win32') {
      const info = lstatSync(folder, { bigint: true })
      if (!info.isDirectory()) changed()
      if (Math.abs(Date.now() - Number(info.mtimeMs)) < 250) fresh.set(folder, info.mtimeNs)
    }
    const entries = readdirSync(folder, { withFileTypes: true })
    if (!entries.length) simple = false
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return entries
  }
  function select(dir: string, name: string, keys: Set<string>) {
    checkName(name)
    if (name.includes('\uFFFD') || ++seen > limits.files * 2) return null
    const key = name.toUpperCase()
    if (keys.has(key)) fail('PATH_COLLISION', '文件名大小写冲突。')
    keys.add(key)
    const rel = dir ? `${dir}/${name}` : name
    // A UTF-16 code unit takes at most three UTF-8 bytes. Count exact bytes
    // only when the name could reach the native limit.
    if (!fitsBytes(name, 255) || !fitsBytes(rel, 4095)) return null
    return rel
  }
  async function visit(dir: string): Promise<boolean> {
    const entries = await listDirectory(dir)
    const keys = new Set<string>()
    for (const entry of entries) {
      const name = entry.name
      const rel = select(dir, name, keys)
      if (!rel) return false
      const reason =
        authorization.reserved.length > 0 &&
        authorization.reserved.some((p) => contains(p, path.join(root, rel)))
          ? 'protected'
          : exclusion(name, entry.isDirectory(), authorization.policy.includeOutputs)
      if (reason) {
        if (rel !== '.git' || !entry.isDirectory()) simple = false
        excluded.push({ path: rel, reason })
      } else if (entry.isDirectory()) {
        if (!(await visit(rel))) return false
      } else if (entry.isFile()) files.push(rel)
      else return false
    }
    return true
  }
  if (!(await visit('')) || files.length > limits.files) return null
  if (fresh.size) {
    await delay(36, undefined, { signal })
    for (const [folder, mtime] of fresh) {
      const info = lstatSync(folder, { bigint: true })
      if (!info.isDirectory() || info.mtimeNs !== mtime) changed()
    }
  }
  const names = files.join('\n')
  if (names.length > 1024 * 1024 || Buffer.byteLength(names) > 2 * 1024 * 1024) return null
  return { count: files.length, names, excluded, simple: simple && excluded.length === 1 }
}

type FilePolicy = Pick<ScanOptions, 'protectedPaths' | 'includeOutputs' | 'signal'>

async function collect(root: string, stage: string | null, options: FilePolicy) {
  if (!canUseNativePool) return null
  const { signal } = options
  const authorization = await resolvePolicy(root, options)
  async function inventory(policy: typeof authorization, beforeRead: boolean) {
    try {
      return await plan(root, policy, signal, beforeRead)
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(String(errorInfo(error).code))) changed()
      throw error
    }
  }
  const list = await inventory(authorization, true)
  if (!list || (!stage && list.count < 128)) return null
  const mode = (stage ? 'capture' : 'scan') + (list.simple ? '-exact' : '')
  let raw: string
  try {
    raw = await invoke(stage ? [mode, root, stage] : [mode, root], [list.names], signal)
  } catch (error) {
    const code = errorInfo(error).code
    if (code === 4 || code === 5 || code === 'ENOENT') return null
    if (code === 3) changed()
    throw error
  }
  const confirmed = await resolvePolicy(root, options)
  if (JSON.stringify(authorization.policy) !== JSON.stringify(confirmed.policy)) changed()
  if (!list.simple) {
    const check = await inventory(confirmed, false)
    if (
      !check ||
      list.names !== check.names ||
      JSON.stringify(list.excluded) !== JSON.stringify(check.excluded)
    )
      changed()
  }
  const { gitPool, files, count, bytes } = JSON.parse(raw) as {
    gitPool?: GitPool
    files: Record<string, TreeFile>
    count: number
    bytes: number
  }
  if (count !== list.count || Object.keys(files).join('\n') !== list.names) {
    // JSON orders integer-like keys numerically even in a sorted plan.
    const visible = new Set(list.names ? list.names.split('\n') : [])
    if (
      count !== visible.size ||
      count !== Object.keys(files).length ||
      Object.keys(files).some((name) => !visible.has(name))
    )
      changed()
  }
  Object.setPrototypeOf(files, null)
  const { policy } = authorization
  const first = {
    policy,
    files,
    count,
    bytes,
    excluded: list.excluded,
    baselineHash: contentHash({ policy, files }),
  }
  return { first, gitPool, raw }
}

export async function tryNativeCapture(root: string, stage: string, options: FilePolicy) {
  const result = await collect(root, stage, options)
  if (!result) return null
  if (!result.raw.startsWith('{"files":{') || !result.raw.endsWith('}'))
    fail('BASELINE_CORRUPT', '独立快照编码异常。')
  if (!result.gitPool) fail('BASELINE_CORRUPT', '独立对象池缺失。')
  return { first: result.first, gitPool: result.gitPool, raw: result.raw }
}

// Hosts requesting file contents or directory callbacks must use scanManifest.
// A read-only scan never creates objects or takes a destination from a caller.
export async function scanWorkspace(directory: string, options: FilePolicy = {}) {
  options.signal?.throwIfAborted()
  const root = await localDirectory(directory)
  const result = await collect(root, null, options)
  return result?.first ?? scanManifest(root, { ...options, parallelRead: true })
}

function fitsBytes(value: string, max: number) {
  return value.length * 3 <= max || Buffer.byteLength(value) <= max
}

function shortPath(name: string) {
  if (name.length * 3 <= 255) return true
  const length = Buffer.byteLength(name)
  return length <= 255 || (length < 4096 && name.split('/').every((part) => Buffer.byteLength(part) <= 255))
}

export function checkoutPlan(files: Record<string, TreeFile>, pool: GitPool) {
  const header: string[] = []
  let total = 0
  for (const name of Object.keys(files)) {
    const file = files[name]
    total += file.size
    if (file.size > 65536 || total > 8 * 1024 * 1024 || !shortPath(name)) return null
    const span = pool.blobs?.[file.sha256]
    if (!span) fail('BASELINE_CORRUPT', '独立基线对象索引缺失。')
    header.push(`${span[0]}\t${span[1]}\t${file.size}\t${file.executable ? 1 : 0}\t${file.sha256}\t${name}\n`)
  }
  header.push('\n')
  return header.join('')
}

export async function nativeCheckout(root: string, header: string, data: Buffer, signal?: AbortSignal) {
  let result: string
  try {
    result = await invoke(['checkout', root], [header, data], signal)
  } catch (error) {
    // Only this exact exit code guarantees that no file has been created.
    if (errorInfo(error).code === 5) return false
    signal?.throwIfAborted()
    fail('MATERIALIZATION_MISMATCH', '独立工作树复验失败。')
  }
  if (result !== 'verified\n') fail('MATERIALIZATION_MISMATCH', '独立工作树复验失败。')
  return true
}
