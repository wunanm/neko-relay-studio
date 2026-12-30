import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { JobRecord, JobState, StepSpec } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { names } from './project.mts'
import { explore, readSource } from './projectContext.mts'
import { reservedFile } from './projectScripts.mts'
import { byteLimit, pathLimit, singleFileLimit } from './reviewBatches.mts'
import { baselineBytes, baselineManifest, captureBaseline, loadBaseline } from './workspace/baseline.mts'
import { sha256 } from './workspace/manifest.mts'
import { scanWorkspace } from './workspace/nativePool.mts'
import { contains, exclusion, localDirectory } from './workspace/policy.mts'

function reject(message: string, code = 'INVALID_EXPLORATION'): never {
  throw Object.assign(Error(message), { code, status: code === 'WORKSPACE_CHANGED' ? 409 : 400 })
}
export function guarded(file: string, exclude: string[]) {
  const lower = file.toLowerCase()
  return (
    exclude.some((p) => lower === p.toLowerCase() || lower.startsWith(`${p.toLowerCase()}/`)) ||
    file.split('/').some((p) => exclusion(p, true, [])) ||
    reservedFile(file) ||
    /(^|\/)(cargo\.(toml|lock)|go\.(sum|mod|work)|pyproject\.toml|requirements[^/]*\.txt|.*\.lock|test_[^/]+\.py|[^/]+_test\.(py|go)|[^/]+\.config\.[^/]+)$/i.test(
      file
    )
  )
}
export function businessFile(file: string, exclude: string[]) {
  return typeof file === 'string' && /\.(?:[cm]?[jt]sx?|css)$/i.test(file) && !guarded(file, exclude)
}
export function explorationOptions(root: string, exclude: string[], options: { protectedPaths?: string[] }) {
  return {
    ...options,
    protectedPaths: [...(options.protectedPaths ?? []), ...exclude.map((p) => path.resolve(root, p))],
  }
}
// Search immutable content objects rather than re-reading mutable source paths.
// No shell, checkout hooks or project interpreter are needed for discovery.
export async function discover({
  home,
  task,
  options,
  exclude,
}: {
  home: string
  task: JobRecord
  options: { protectedPaths: string[] }
  exclude?: string[]
}) {
  const root = await localDirectory(task.workspacePath)
  if (!Array.isArray(exclude) || exclude.some((p) => typeof p !== 'string' || !p.trim()))
    reject('排除项应为相对路径。')
  const excluded = names(exclude)
  const parent = await localDirectory(path.dirname(home))
  const pool = path.join(parent, path.basename(home), 'base')
  if (contains(root, pool) || contains(pool, root)) reject('基线存储需位于项目之外。')
  await mkdir(pool, { recursive: true, mode: 0o700 })
  const policy = explorationOptions(root, excluded, options)
  const receipt = await captureBaseline(root, pool, policy)
  if (!receipt) throw Error('NO_BASELINE')
  const base = await loadBaseline(pool, receipt)
  const paths = Object.keys(base.files).filter((file) => businessFile(file, excluded))
  const result = await explore({ workspacePath: root, query: task.command }, options, {
    paths,
    async bytes(file: string) {
      const entry = base.files[file]
      if (!entry || entry.size > 262144) reject('文件超出片段读取限制。')
      return baselineBytes(pool, base, file)
    },
  })
  const refs = result.items.map(({ file, text, hash, line }) => ({ file, text, hash, line }))
  task.orchestration.context = { refs, attachments: [], permissions: {}, library: '', receipts: [] }
  task.orchestration.planning.discovery = {
    version: 1,
    excluded,
    receipt,
    visited: result.visited,
    total: result.total,
    matched: refs.map((r) => r.file),
  }
}
export async function checkDiscovery(
  root: string,
  discovery: { excluded: string[]; receipt: { baselineHash: string } },
  options: { protectedPaths?: string[] }
) {
  const policy = explorationOptions(root, discovery.excluded, options)
  if ((await scanWorkspace(root, policy)).baselineHash !== discovery.receipt.baselineHash)
    reject('探索基线已变化，请重新检索并审阅计划。', 'WORKSPACE_CHANGED')
}
export function changeReview(
  changes: {
    after?: { sha256: string; size: number } | null
    before?: { sha256: string } | null
    type: string
    path: string
  }[],
  scope: string[],
  excluded: string[]
) {
  const pairs = new Map()
  for (const change of changes) {
    if (!['deleted', 'added'].includes(change.type)) continue
    const hash = change.after?.sha256 ?? change.before?.sha256
    if (!hash) continue
    if (!pairs.has(hash)) pairs.set(hash, [])
    pairs.get(hash).push(change)
  }
  return changes.map(
    (c: {
      after?: { sha256: string; size: number } | null
      before?: { sha256: string } | null
      type: string
      path: string
    }) => {
      const peers = pairs.get(c.after?.sha256 ?? c.before?.sha256)
      const match =
        peers?.length === 2 && peers.includes(c)
          ? peers.find((x: { type: string }) => x.type !== c.type)?.path
          : undefined
      const outside = !scope.includes(c.path)
      return {
        path: c.path,
        type: c.type,
        hash: c.after?.sha256,
        renamePeer: match,
        outside,
        bytes: c.after?.size ?? 0,
        review:
          guarded(c.path, excluded) || c.type === 'deleted'
            ? 'protected'
            : outside
              ? 'integration'
              : 'assigned',
      }
    }
  )
}

// Read a pinned object only when a task actually asks for it. The signed-off
// manifest is shared within one step, never with a different task or attempt.
export function discoveryAccess(home: string, state: JobState, signal?: AbortSignal) {
  const discovery = state.planning?.discovery
  if (!discovery) return
  const { receipt, excluded } = discovery
  const { read, manifest } = snapshotReader(home, receipt, excluded, signal)
  return {
    baselineHash: receipt.baselineHash,
    read,
    // A proposal is an inert snapshotted diff. It cannot change the plan,
    // member permissions, another draft or the original until reviewed.
    async propose(
      entries: { path: string; content: string }[] | undefined,
      node: StepSpec,
      draft: Record<string, string>
    ) {
      if (
        !Array.isArray(entries) ||
        !entries.length ||
        entries.length > 8 ||
        !node.writeScope.every((f) => Object.hasOwn(draft, f))
      )
        return
      const settings = state.planning.batchReview
      const base = await manifest()
      const reserved = new Set(
        [...state.project.files, ...state.project.references].map((f) => f.toLowerCase())
      )
      if (state.project.files.length + entries.length > pathLimit(settings)) return
      const index = new Map(Object.keys(base.files).map((f) => [f.toLowerCase(), f]))
      const files = { ...draft },
        changes = []
      let bytes = Object.values<string>(files).reduce((n, text) => n + Buffer.byteLength(text), 0)
      for (const { path: file, content } of entries) {
        if (
          !businessFile(file, excluded) ||
          reserved.has(file.toLowerCase()) ||
          typeof content !== 'string' ||
          content.includes('\0') ||
          names([file])[0] !== file
        )
          return
        const size = Buffer.byteLength(content)
        bytes += size
        if (size > singleFileLimit || bytes > byteLimit(settings)) return
        const current = index.get(file.toLowerCase())
        if (current && (current !== file || (await read(file)) === undefined)) return
        const row = await readSource('', file, {}, { bytes: async () => Buffer.from(content) })
        if (row.body !== content || (current && base.files[file].sha256 === row.hash)) return
        reserved.add(file.toLowerCase())
        files[file] = content
        changes.push({
          path: file,
          type: current ? 'modified' : 'added',
          outside: true,
          review: 'integration',
          bytes: size,
          hash: sha256(content),
        })
      }
      return { files, changes, baselineHash: receipt.baselineHash }
    },
    async verify({
      baseline,
      source,
    }: {
      baseline: Record<string, string | null>
      source: Record<string, string | null>
    }) {
      const base = await manifest()
      for (const [file, hash] of Object.entries(baseline)) {
        if (!businessFile(file, excluded)) reject('该路径不在已授权的业务源码范围内。')
        const pinned = Object.hasOwn(base.files, file) ? base.files[file].sha256 : null
        if (pinned !== hash) reject('目标与探索基线不一致，请重新检索。', 'WORKSPACE_CHANGED')
        if (hash !== null && (await read(file)) !== source[file])
          reject('该文件可能包含凭据或超出读取范围，请调整计划。')
      }
    },
    async search(query: string, existing: object, limit: number) {
      const base = await manifest()
      const matches = []
      for (const file of Object.keys(base.files)) {
        if (matches.length >= limit) break
        if (Object.hasOwn(existing, file)) continue
        const text = await read(file)
        if (!text?.includes(query)) continue
        for (const [i, line] of text.split('\n').entries()) {
          if (!line.includes(query)) continue
          matches.push({ path: file, line: i + 1, text: line.slice(0, 220) })
          if (matches.length >= limit) break
        }
      }
      return matches
    },
  }
}

// The compiler receives a reader only, never discovery or write capabilities.
export function nativeBuildAccess(home: string | undefined, state: JobState, signal?: AbortSignal) {
  const p = state.planning
  const receipt = state.project?.nativeBase
  if (!home || !p?.conversationExecution || !p.native || !receipt) return
  const excluded = (p.forbiddenPaths ?? []).map((f) => f.replace(/\/+$/, ''))
  const { read, manifest } = snapshotReader(home, receipt, excluded, signal)
  async function matchesInput(file: string, hash: string | null) {
    const base = await manifest()
    if (hash === null) return !Object.hasOwn(base.files, file) && !base.excluded.some((e) => e.path === file)
    return Object.hasOwn(base.files, file) && base.files[file].sha256 === hash
  }
  return { read, matchesInput }
}
function snapshotReader(
  home: string,
  receipt: Parameters<typeof baselineManifest>[1],
  excluded: string[],
  signal?: AbortSignal
) {
  const pool = path.join(home, 'base')
  let loaded: ReturnType<typeof baselineManifest>
  function manifest() {
    signal?.throwIfAborted()
    loaded ??= baselineManifest(pool, receipt, { signal })
    return loaded
  }
  async function read(
    file: string,
    fallback?: { input: string; hash: string; prefer: string[]; reserve: (bytes: number) => boolean }
  ) {
    if (!businessFile(file, excluded)) return
    const base = await manifest()
    if (!Object.hasOwn(base.files, file) || base.files[file].size > 262144) return
    // A declaration fallback must not override a TS implementation or follow
    // an excluded implementation. Charge its bytes before inspecting content.
    if (fallback) {
      if (base.files[fallback.input]?.sha256 !== fallback.hash)
        reject('引用源码与本地快照不一致。', 'WORKSPACE_CHANGED')
      if (
        fallback.prefer.some(
          (name) => Object.hasOwn(base.files, name) || base.excluded.some((e) => e.path === name)
        )
      )
        return
      if (!fallback.reserve(base.files[file].size)) return
    }
    try {
      const row = await readSource(
        '',
        file,
        {},
        {
          bytes: (name: string) => baselineBytes(pool, base, name, signal),
        }
      )
      if (row.file === file) return row.body
    } catch (error) {
      signal?.throwIfAborted()
      if (
        !['INVALID_PROJECT_CONTEXT', 'INVALID_SCOPE', 'INVALID_PATH'].includes(String(errorInfo(error).code))
      )
        throw error
    }
  }
  return { read, manifest }
}
