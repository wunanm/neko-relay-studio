import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import path from 'node:path'
import {
  commandPaths,
  excludedPath,
  executionIntent,
  executionScope,
} from '../../../packages/protocol/index.mts'
import type { DraftInput, ReconSnapshot } from '../contracts.mjs'
import { normalizeRelativePath, reconFileValidator, validateWorkspaceFile } from '../handoffBuilder.mts'
import { localWorkspace, protectedFile } from '../runtimeSafety.mts'
import { hasWatchedIndex, locateCode } from './codeIndex.mts'
import { exclusion, localDirectory } from './workspace/policy.mts'

type Options = { protectedPaths?: string[]; conversationHint?: string }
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
const indexKey = (root: string, head: string | null = null, stamp = '') => JSON.stringify([root, head, stamp])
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
  if (input.planning?.conversationExecution) return files
  for (const raw of commandPaths(input.command ?? '')) {
    if (files.size >= 32) break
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
    const matches = (s: Stats) =>
      s.isFile() &&
      s.dev === stat.dev &&
      s.ino === stat.ino &&
      s.nlink === 1 &&
      s.size === stat.size &&
      s.mtimeMs === stat.mtimeMs &&
      s.ctimeMs === stat.ctimeMs
    if (!matches(await handle.stat())) return
    const buffer = Buffer.allocUnsafe(stat.size + 1)
    let count = 0
    while (count < buffer.length) {
      checkTime(deadline)
      const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count)
      if (!bytesRead) break
      count += bytesRead
    }
    checkTime(deadline)
    if (count !== stat.size) return
    const [after, atPath] = await Promise.all([handle.stat(), lstat(file)])
    checkTime(deadline)
    return matches(after) && matches(atPath) ? buffer.subarray(0, count) : undefined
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

export async function contextCandidates(root: string, options: Options) {
  const names = new Set<string>()
  const deadline = { signal: AbortSignal.timeout(4500), end: performance.now() + 4500 }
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
  const protectedSet = new Set(options.protectedPaths?.map((p) => path.resolve(p).toLowerCase()))
  const allowed = (n: string) => safeReconPath(n) && !protectedSet.has(path.resolve(root, n).toLowerCase())
  const report = (n: string) => {
    if (names.size < 6000 && allowed(n)) names.add(n)
  }
  await validateWorkspaceFile(root, 'neko-probe', options)
  const indexed = await gitMetadata(root, deadline, snapshot, report, allowed, options).catch(() => false)
  if (!indexed) {
    if (
      snapshot.isGitRepo ||
      (await lstat(path.join(root, '.git')).then(
        () => true,
        (e) => e.code !== 'ENOENT'
      ))
    )
      throw Error('无法安全读取 Git 文件清单')
    await listFiles(root, deadline, report)
  }
  return [...names]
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

// Approved conversation text can affect ranking only. Keep exact user-mentioned
// paths through query truncation, without moving them into requested() or files.
function locationQuery(command: string, hint: string | undefined, names: string[], excluded: string[]) {
  if (!hint) return command
  const known = new Set(names)
  const mentions = (value: string) =>
    [...commandPaths(value)]
      .map((file) => file.replaceAll('\\', '/').replace(/^\.\//, ''))
      .filter((file) => known.has(file) && !excludedPath(file, excluded))
  if (mentions(command).length) return command
  const history = hint.slice(0, 4000)
  const paths = [...new Set(mentions(history))].slice(0, 3)
  return [command, paths.length ? paths.join(' ') : history].join(' ')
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
  const timedBudget = input.planning?.conversationExecution && input.planning.autoScopeLimit ? 150 : budget
  const signal = AbortSignal.timeout(timedBudget)
  const deadline = { signal, end: start + timedBudget }
  const index = createIndex(input.command?.slice(0, 65536) ?? '', snapshot)
  const p = input.planning
  const command = input.command ?? ''
  const restricted = executionIntent(command).readRestricted
  const files = requested(input)
  if (restricted) {
    const allowed = executionScope(command).files
    if (
      !p?.conversationExecution ||
      !allowed.length ||
      allowed.length !== files.size ||
      !allowed.every((f) => files.has(f))
    )
      return snapshot
  }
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
    const names: string[] = []
    function report(file: string) {
      index.report(file)
      if (p?.conversationExecution && p.autoScopeLimit && names.length < 6000) names.push(file)
    }
    let stamp = ''
    async function collect() {
      const indexed = await gitMetadata(root, deadline, snapshot, report, permitted, options).catch(
        () => false
      )
      const origin = indexed ? path.join(root, '.git', 'index') : root
      stamp = await lstat(origin, { bigint: true })
        .then((s) => String(s.mtimeNs))
        .catch(() => '')
      checkTime(deadline)
      if (indexed) return
      checkTime(deadline)
      snapshot.totalTrackedFiles = 0
      // A rename expires the symbol index. Do not rebuild it from an older
      // listing. Without a live watcher (including an unreadable Git index)
      // rescan the bounded directory set for automatic scope selection.
      if (
        p?.conversationExecution &&
        p.autoScopeLimit &&
        (snapshot.isGitRepo || !hasWatchedIndex(indexKey(root, snapshot.headCommit, stamp)))
      )
        cache.delete(root)
      await listFiles(root, deadline, (file) => {
        if (!permitted(file)) return
        report(file)
        snapshot.totalTrackedFiles++
      })
    }
    await Promise.allSettled([...files].slice(0, 32).map(inspect))
    checkTime(deadline)
    // Even the Git dirty-path probe can open unrelated files.
    if (restricted) return
    await collect()
    if (p?.conversationExecution && p.autoScopeLimit && names.length) {
      const excluded = [...(p.forbiddenPaths ?? []), ...(p.references ?? []), ...(p.test ? [p.test] : [])]
      const validateSource = reconFileValidator(root, options.protectedPaths)
      snapshot.candidateHints = await locateCode(
        indexKey(root, snapshot.headCommit, stamp),
        names,
        locationQuery(input.command ?? '', options.conversationHint, names, excluded),
        excluded,
        async (file, signal, end) => {
          const warm = { signal, end }
          checkTime(warm)
          const { absolute } = await validateSource(file)
          checkTime(warm)
          const stat = await lstat(absolute)
          const bytes = await boundedFile(absolute, stat, 256 * 1024, warm)
          return bytes && !bytes.includes(0) ? bytes.subarray(0, 48000).toString('utf8') : undefined
        },
        deadline.end,
        root,
        signal,
        () => {
          snapshot.partial = true
        }
      )
    }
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
    candidatePaths:
      snapshot.candidateHints?.map((h) => h.path) ?? (p?.conversationExecution ? [] : index.candidates()),
    dirtyPaths: [...snapshot.dirtyPaths],
    detectedRunners: [...snapshot.detectedRunners],
    lineCounts: { ...lines },
    partial: expired(deadline) || !!snapshot.partial,
    elapsedMs: performance.now() - start,
  }
}
