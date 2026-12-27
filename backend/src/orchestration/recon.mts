import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import path from 'node:path'
import type { DraftInput, ReconSnapshot } from '../contracts.mjs'
import { normalizeRelativePath, validateWorkspaceFile } from '../handoffBuilder.mts'
import { localWorkspace, protectedFile } from '../runtimeSafety.mts'
import { exclusion, localDirectory } from './workspace/policy.mts'

type Options = { protectedPaths?: string[] }
type Runner = ReconSnapshot['detectedRunners'][number]
// Leave time for copying the snapshot and returning through the task handler.
const budget = 45
type Deadline = { signal: AbortSignal; end: number }
function expired({ signal, end }: Deadline) {
  return signal.aborted || performance.now() >= end
}
function checkTime(deadline: Deadline) {
  if (expired(deadline)) throw Error('PROBE_TIMEOUT')
}
const cache = new Map<string, { until: number; files: string[] }>()
const runners: [RegExp, Runner][] = [
  [/\.(?:test|spec)\.[cm]?[jt]sx?$/i, 'node_test'],
  [/(?:^|\/)vitest\.(?:config|workspace)\./i, 'vitest'],
  [/(?:^|\/)(?:pytest\.ini|conftest\.py|test_.+\.py|.+_test\.py)$/i, 'pytest'],
  [/(?:^|\/)Cargo\.toml$/i, 'cargo'],
  [/(?:^|\/)tsconfig(?:\..+)?\.json$/i, 'tsc'],
  [/(?:^|\/)biome\.jsonc?$/i, 'biome'],
]

export function safeReconPath(file: string) {
  if (
    typeof file !== 'string' ||
    !file ||
    file.length > 500 ||
    protectedFile(file) ||
    /\.(?:db|sqlite|exe|dll)$/i.test(file)
  )
    return false
  const parts = file.split('/')
  if (
    parts.some(
      (p, i) => p.startsWith('.') || p.toLowerCase() === '__proto__' || exclusion(p, i < parts.length - 1, [])
    )
  )
    return false
  try {
    return normalizeRelativePath(file) === file
  } catch {
    return false
  }
}

function requested(input: Partial<DraftInput>) {
  const files = new Set<string>()
  const add = (file: string) => {
    if (typeof file !== 'string') return
    const name = file.replaceAll('\\', '/').replace(/^\.\//, '')
    if (!files.has(name) && safeReconPath(name)) files.add(name)
  }
  for (const name of input.planning?.files ?? []) {
    if (files.size >= 32) break
    add(name)
  }
  // Keep the complete token. Do not turn an absolute path or ../x.ts into x.ts.
  const command = input.command?.slice(0, 65536) ?? ''
  // Tokenise once. Repeated @ signs or separators in a long message
  // must not trigger quadratic rescans, and a drive prefix must stay intact.
  const tokens = command.split(/[\s，。；、（）()<>："'「」\x60,;!?！？]+/u)
  for (const token of tokens) {
    if (files.size >= 32) break
    if (!token || token.length > 502) continue
    const raw = token.replace(/^(?:[\p{Script=Han}]+)?@/u, '').replace(/[.:]$/, '')
    if (!/^[\p{L}\p{N}._$@/\\-]+\.[\p{L}\p{N}_$-]+$/u.test(raw)) continue
    add(raw)
  }
  return files
}

// Keep directories and file bytes bounded independently. Neither the cache
// nor an index record is sufficient to authorize a read of explicit paths.
async function boundedFile(file: string, stat: Stats, limit: number, deadline: Deadline) {
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return
  checkTime(deadline)
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    const current = await handle.stat()
    if (
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.nlink !== 1 ||
      current.size !== stat.size ||
      !current.isFile()
    )
      return
    const buffer = Buffer.allocUnsafe(stat.size + 1)
    let count = 0
    while (count < buffer.length) {
      checkTime(deadline)
      const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count)
      if (!bytesRead) break
      count += bytesRead
    }
    return count === stat.size ? buffer.subarray(0, count) : undefined
  } finally {
    await handle.close()
  }
}

async function inspectFile(
  root: string,
  name: string,
  options: Options,
  deadline: Deadline,
  measure: boolean
) {
  const { absolute } = await validateWorkspaceFile(root, name, options)
  checkTime(deadline)
  const stat = await lstat(absolute)
  if (!stat.isFile() || stat.nlink !== 1) return
  if (!measure || stat.size > 256 * 1024) return { name }
  const bytes = await boundedFile(absolute, stat, 256 * 1024, deadline)
  if (!bytes || bytes.includes(0)) return
  const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const lines = body ? body.replace(/(?:\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/, 601).length : 0
  return { name, lines }
}

async function listFiles(root: string, deadline: Deadline, report: (name: string) => void) {
  const saved = cache.get(root)
  if (saved && saved.until > Date.now()) {
    for (const file of saved.files) {
      checkTime(deadline)
      report(file)
    }
    return
  }
  const todo = ['']
  const files: string[] = []
  for (let i = 0; i < todo.length && files.length < 2400; i++) {
    checkTime(deadline)
    const prefix = todo[i]
    if (prefix) await validateWorkspaceFile(root, `${prefix}neko-probe`)
    const dir = await opendir(path.join(root, prefix))
    for await (const item of dir) {
      checkTime(deadline)
      if (item.isSymbolicLink()) continue
      const name = prefix + item.name
      if (item.isDirectory()) {
        if (
          todo.length < 80 &&
          !item.name.startsWith('.') &&
          !exclusion(item.name, true, []) &&
          name.split('/').length < 7 &&
          safeReconPath(`${name}/neko-probe`)
        )
          todo.push(`${name}/`)
      } else if (item.isFile() && safeReconPath(name)) {
        report(name)
        files.push(name)
        if (files.length >= 2400) break
      }
    }
  }
  checkTime(deadline)
  if (cache.size >= 8) cache.delete(cache.keys().next().value ?? '')
  cache.set(root, { until: Date.now() + 3000, files })
}

// Treat repository metadata as untrusted input on every platform. Do not
// spawn a child process, follow worktree pointers, read configuration, invoke
// hooks/filters or share this approximate status with the writeback verifier.
async function gitBytes(metadata: string, file: string, limit: number, deadline: Deadline) {
  let target = metadata
  const parts = file.split('/')
  for (const part of parts.slice(0, -1)) {
    checkTime(deadline)
    target = path.join(target, part)
    if (!(await lstat(target)).isDirectory()) return
  }
  checkTime(deadline)
  const pathname = path.join(target, parts[parts.length - 1])
  return boundedFile(pathname, await lstat(pathname), limit, deadline)
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
async function resolveHead(metadata: string, deadline: Deadline) {
  const ref = (await gitBytes(metadata, 'HEAD', 1024, deadline))?.toString().trim()
  if (!ref?.startsWith('ref: refs/heads/')) return ref
  const name = ref.slice(5)
  if (!safeReconPath(name)) return
  const loose = await gitBytes(metadata, name, 1024, deadline).catch(() => undefined)
  if (loose) return loose.toString().trim()
  const packed = await gitBytes(metadata, 'packed-refs', 128 * 1024, deadline)
  return packed
    ?.toString()
    .split('\n')
    .find((line) => line.endsWith(` ${name}`))
    ?.split(' ')[0]
}

type IndexHint = { name: string; size: number; seconds: number; nanos: number }

async function changed(root: string, hint: IndexHint, options: Options, deadline: Deadline) {
  checkTime(deadline)
  const { absolute } = await validateWorkspaceFile(root, hint.name, options)
  checkTime(deadline)
  const info = await lstat(absolute).catch(() => null)
  if (!info || hint.size !== info.size || hint.seconds !== Math.floor(info.mtimeMs / 1000)) return true
  return !!hint.nanos && Math.abs((info.mtimeMs % 1000) - hint.nanos / 1e6) > 0.01
}

function indexEntry(index: Buffer, offset: number) {
  if (offset + 62 >= index.length) return
  const flags = index.readUInt16BE(offset + 60)
  const from = offset + (flags & 0x4000 ? 64 : 62)
  const end = index.indexOf(0, from)
  if (end < 0 || end - from > 4095 || end - from !== (flags & 4095)) return
  const name = index.toString('utf8', from, end)
  const hint = {
    name,
    size: index.readUInt32BE(offset + 36),
    seconds: index.readUInt32BE(offset + 8),
    nanos: index.readUInt32BE(offset + 12),
  }
  return { hint, next: offset + Math.ceil((end + 1 - offset) / 8) * 8 }
}

async function gitMetadata(
  root: string,
  deadline: Deadline,
  snapshot: ReconSnapshot,
  report: (name: string) => void,
  permitted: (name: string) => boolean,
  options: Options
) {
  const metadata = path.join(root, '.git')
  if (!(await lstat(metadata)).isDirectory()) return false
  snapshot.isGitRepo = true
  // Only SHA-1 index v2/v3 supports the bounded fast path below. Status
  // uses a few stat hints and intentionally makes no claim about clean files.
  snapshot.partial = true
  const [head, index] = await Promise.all([
    resolveHead(metadata, deadline).catch(() => undefined),
    gitBytes(metadata, 'index', 2 * 1024 * 1024, deadline).catch(() => undefined),
  ])
  if (head && oid.test(head)) snapshot.headCommit = head
  if (head?.length === 64 || !index || index.length < 32 || index.toString('ascii', 0, 4) !== 'DIRC')
    return false
  const version = index.readUInt32BE(4)
  if (version !== 2 && version !== 3) return false
  const count = index.readUInt32BE(8)
  if (count > (index.length - 32) / 64) return false
  snapshot.totalTrackedFiles = count
  const inspect: IndexHint[] = []
  let offset = 12
  for (let i = 0; i < count; i++) {
    checkTime(deadline)
    const entry = indexEntry(index, offset)
    if (!entry) return false
    const { hint } = entry
    if (permitted(hint.name)) {
      report(hint.name)
      if (snapshot.explicitPaths.includes(hint.name) || inspect.length < 8) inspect.push(hint)
    }
    offset = entry.next
  }
  await Promise.allSettled(
    inspect.map(async (hint) => {
      if (await changed(root, hint, options, deadline)) snapshot.dirtyPaths.push(hint.name)
    })
  )
  return true
}

function createIndex(command: string, snapshot: ReconSnapshot) {
  const terms = [...new Set(command.toLowerCase().match(/[a-z0-9_$-]{3,}|[\p{Script=Han}]{2,}/gu))]
    .filter((s) => !/^(?:fix|add|the|and|for|now|src|mjs|mts|tsx|jsx|css|json|html)$/.test(s))
    .slice(0, 16)
  const ranked: { name: string; score: number }[] = []
  function report(name: string) {
    for (const [pattern, runner] of runners)
      if (pattern.test(name) && !snapshot.detectedRunners.includes(runner))
        snapshot.detectedRunners.push(runner)
    const lower = name.toLowerCase()
    const base = path.posix.basename(lower)
    let score = snapshot.explicitPaths.includes(name) ? 100 : 0
    for (const key of terms) {
      if (base.includes(key)) score += 3
      else if (lower.includes(key)) score++
    }
    if (!score || ranked.some((item) => item.name === name)) return
    const pos = ranked.findIndex((r) => score > r.score || (r.score === score && name < r.name))
    if (pos < 0 && ranked.length >= 16) return
    ranked.splice(pos < 0 ? ranked.length : pos, 0, { name, score })
    if (ranked.length > 16) ranked.pop()
  }
  return { report, candidates: () => ranked.map((item) => item.name) }
}

export async function recon(input: Partial<DraftInput>, options: Options = {}): Promise<ReconSnapshot> {
  const start = performance.now()
  const snapshot: ReconSnapshot = {
    isGitRepo: false,
    headCommit: null,
    dirtyPaths: [],
    explicitPaths: [],
    candidatePaths: [],
    totalTrackedFiles: 0,
    detectedRunners: [],
    elapsedMs: 0,
  }
  const workspace = input.workspacePath
  if (!workspace || input.planning?.textOnly || input.mode === 'single' || !localWorkspace(workspace))
    return snapshot
  const signal = AbortSignal.timeout(budget)
  const deadline = { signal, end: start + budget }
  const index = createIndex(input.command?.slice(0, 65536) ?? '', snapshot)
  const files = requested(input)
  const p = input.planning
  snapshot.requestedPaths = files.size
  const lines: Record<string, number> = {}
  async function probe(workspace: string) {
    const root = await localDirectory(workspace)
    if (!localWorkspace(root)) return
    const blocked = new Set(options.protectedPaths?.map((file) => path.resolve(file).toLowerCase()))
    const permitted = (name: string) =>
      safeReconPath(name) && (!blocked.size || !blocked.has(path.resolve(root, name).toLowerCase()))
    const inspect = async (name: string) => {
      if (!permitted(name)) return
      const measure =
        files.size === 1 &&
        !!(p?.files?.length ? p.files.includes(name) : p?.proposeFiles) &&
        !p?.references?.includes(name) &&
        p?.test !== name
      const entry = await inspectFile(root, name, options, deadline, measure)
      if (!entry) return
      snapshot.explicitPaths.push(name)
      if (entry.lines !== undefined) lines[name] = entry.lines
    }
    async function collect() {
      const indexed = await gitMetadata(root, deadline, snapshot, index.report, permitted, options).catch(
        () => false
      )
      if (indexed) return
      checkTime(deadline)
      snapshot.totalTrackedFiles = 0
      await listFiles(root, deadline, (file) => {
        if (!permitted(file)) return
        index.report(file)
        snapshot.totalTrackedFiles++
      })
    }
    await Promise.allSettled([...files].slice(0, 32).map(inspect))
    checkTime(deadline)
    await collect()
  }
  await Promise.race([
    probe(workspace).catch(() => {
      snapshot.partial = true
    }),
    new Promise<void>((resolve) =>
      signal.addEventListener('abort', resolve.bind(null, undefined), { once: true })
    ),
  ])
  // Never expose arrays that a late filesystem completion could mutate.
  return {
    ...snapshot,
    explicitPaths: [...files].filter((name) => snapshot.explicitPaths.includes(name)),
    candidatePaths: index.candidates(),
    dirtyPaths: [...snapshot.dirtyPaths],
    detectedRunners: [...snapshot.detectedRunners],
    lineCounts: { ...lines },
    partial: expired(deadline) || !!snapshot.partial,
    elapsedMs: performance.now() - start,
  }
}
