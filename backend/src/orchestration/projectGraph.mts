import { isBuiltin } from 'node:module'
import path from 'node:path'
import { excludedPath, executionTier, pathKey } from '../../../packages/protocol/index.mts'
import type { JobRecord, JobState, TurnResult } from '../contracts.mjs'
import { channelFileAllowed } from '../workspaceFilePolicy.mts'
import { browserCompiler } from './formatChecks.mts'
import type { HostLibraries } from './libraryTypes.mts'
import { hasTypeApproval } from './localReview.mts'
import { authorizeStatic, type StaticReview } from './reviewedChecks.mts'
import type { DeclarationAccess } from './typeDependencies.mts'
import { sha256 } from './workspace/manifest.mts'

type Syntax = {
  type?: string
  source?: { value?: string }
  argument?: { value?: string }
  callee?: { type?: string }
  property?: { name?: string }
  object?: { type?: string; meta?: { name?: string }; property?: { name?: string } }
  arguments?: { type?: string; value?: string }[]
}
type Parser = { babelParse(text: string, options: object): { program: Syntax } }

// Only literal references in snapshot code are edges. Never resolve code,
// comments, strings that look like imports, project plugins or tsconfig paths.
async function imports(file: string, source: string) {
  const parser = (await browserCompiler()) as Parser
  const plugins: unknown[] = [['typescript', { dts: /\.d\.[cm]?ts$/i.test(file) }]]
  if (file.endsWith('x')) plugins.push('jsx')
  let vite = false
  const names = new Set<string>()
  try {
    const stack: unknown[] = [parser.babelParse(source, { sourceType: 'unambiguous', plugins }).program]
    while (stack.length) {
      const item = stack.pop()
      if (!item || typeof item !== 'object') continue
      if (Array.isArray(item)) {
        for (const child of item) stack.push(child)
        continue
      }
      const n = item as Syntax
      if (
        n.type === 'MemberExpression' &&
        n.object?.type === 'MetaProperty' &&
        n.object.meta?.name === 'import' &&
        n.object.property?.name === 'meta' &&
        n.property?.name === 'env'
      )
        vite = true
      const value =
        n.type === 'TSImportType'
          ? n.argument?.value
          : n.type === 'CallExpression' &&
              n.callee?.type === 'Import' &&
              n.arguments?.[0]?.type === 'StringLiteral'
            ? n.arguments[0].value
            : [
                  'ImportDeclaration',
                  'ExportNamedDeclaration',
                  'ExportAllDeclaration',
                  'ImportExpression',
                ].includes(n.type ?? '')
              ? n.source?.value
              : undefined
      if (typeof value === 'string') names.add(value)
      for (const [key, val] of Object.entries(item))
        if (key !== 'loc' && key !== 'extra' && val && typeof val === 'object') stack.push(val)
    }
  } catch {
    // Let the compiler diagnose unsupported input without guessing any paths.
    names.clear()
    vite = false
  }
  return { names, vite }
}

function paths(input: string, name: string, denied: string[]) {
  if (!/^\.{1,2}\//.test(name) || /[\\%?#:]/.test(name)) return []
  const tail = name.replace(/^(?:\.\/|(?:\.\.\/)+)/, '')
  if (!channelFileAllowed(tail)) return []
  const p = path.posix.join(path.posix.dirname(input), name)
  if (!channelFileAllowed(p) || excludedPath(p, denied)) return []
  const js = /^(.*)\.([cm]?)js$/.exec(p)
  let choices: string[] = []
  if (js) {
    const [, base, m] = js
    choices = [`${base}.${m}ts`, ...(!m ? [`${base}.tsx`] : []), `${base}.d.${m}ts`, p]
  } else if (/\.(?:[mc]?ts|[jt]sx)$/.test(p)) choices = [p]
  else if (!path.posix.extname(p))
    choices = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.d.ts'].map(
      (x) => p + x
    )
  // Never reach an excluded implementation by asking for a different suffix.
  if (
    choices.some(
      (f) =>
        !channelFileAllowed(f) ||
        excludedPath(f, denied) ||
        executionTier(f) !== 1 ||
        /\.(?:test|spec)\./i.test(f)
    )
  )
    return []
  return choices
}

export type ProjectGraph = {
  modules: Map<string, string>
  libraries: HostLibraries
  node: boolean
  compiler: boolean
  limited: boolean
}
function collectLibraries(graph: ProjectGraph, vite: boolean, names: Set<string>) {
  const libs = graph.libraries
  for (const name of names) {
    if (isBuiltin(name)) graph.node = true
    if (name === 'esbuild') graph.compiler = true
    if (
      name === 'react' ||
      name.startsWith('react/') ||
      name === 'react-dom' ||
      name.startsWith('react-dom/')
    )
      libs.react = true
    if (name === 'lucide-react') libs.icons = true
    if (name === 'zod' || name.startsWith('zod/')) libs.zod = true
    if (name === '@openuidev/react-lang' || name === '@openuidev/lang-core') libs.openui = true
  }
  if (vite) libs.vite = true
}

type Source = { file: string; hash: string | null; source: string; depth: number }
type Reader = NonNullable<DeclarationAccess>
type Candidate = NonNullable<TurnResult['files']>
type Walk = {
  graph: ProjectGraph
  queue: Source[]
  seen: Set<string>
  tried: Set<string>
  reserve: (bytes: number) => boolean
  local: Reader
  signal?: AbortSignal
}

async function collectRoots(state: JobState, roots: Set<string>, candidate: Candidate, local: Reader) {
  const { project, planning } = state
  const queue: Source[] = []
  for (const file of roots) {
    if (!/\.[cm]?[jt]sx?$/i.test(file)) continue
    if (!channelFileAllowed(file) || excludedPath(file, planning.forbiddenPaths ?? []))
      throw Error('文件不在授权范围内')
    const hash = project.baseline[file]
    if (!(await local.matchesInput(file, hash))) throw Error('原始源码与已批准快照不一致')
    const source = hash === null ? candidate[file] : project.source[file]
    if (typeof source !== 'string' || (hash !== null && sha256(source) !== hash)) throw Error('源文件不匹配')
    queue.push({ file, source, hash, depth: 0 })
  }
  return queue
}

async function visit(walk: Walk, input: Source, options: string[]) {
  const { seen, tried, local, reserve, graph, queue } = walk
  const { file, hash, depth } = input
  for (const [i, target] of options.entries()) {
    const key = pathKey(target)
    if (seen.has(key)) return
    if (tried.has(key)) continue
    if (depth >= 24 || tried.size >= 1536 || graph.modules.size >= 384) {
      graph.limited = true
      return
    }
    tried.add(key)
    walk.signal?.throwIfAborted()
    const value =
      hash === null
        ? await local.read(target)
        : await local.read(target, { input: file, hash, prefer: options.slice(0, i), reserve })
    if (value === undefined) {
      if (hash === null || graph.limited) return
      continue
    }
    if (hash === null && !reserve(Buffer.byteLength(value))) return
    seen.add(key)
    graph.modules.set(target, value)
    queue.push({ file: target, source: value, hash: sha256(value), depth: depth + 1 })
    return
  }
}

async function walkSource(walk: Walk, input: Source, state: JobState, candidate: Candidate) {
  const { graph } = walk
  const { file, source, hash } = input
  const { names, vite } = await imports(file, source)
  if (hash !== null) collectLibraries(graph, vite, names)
  const body = candidate[file]
  if (typeof body === 'string' && !graph.node) {
    const current = body === source ? names : (await imports(file, body)).names
    graph.node = [...current].some(isBuiltin)
  }
  // For a newly drafted test the only possible new root is determined by
  // the approved path, never by a path invented in the candidate body.
  let peer: string | undefined
  if (hash === null) {
    if (!state.planning.draftUnit || !/\.(?:test|spec)\.[cm]?[jt]s$/.test(file)) return
    peer = file.replace(/\.(?:test|spec)(?=\.[^.]+$)/, '')
  }
  for (const specifier of names) {
    const options = paths(file, specifier, state.planning.forbiddenPaths ?? [])
    if (!options.length || (peer && options[0] !== peer)) continue
    await visit(walk, input, options)
    if (graph.limited) return
  }
}

export async function reviewedGraph(
  task: JobRecord,
  files: string[],
  candidate: Candidate,
  local: DeclarationAccess,
  signal?: AbortSignal,
  review?: StaticReview
) {
  if (
    !review ||
    !local ||
    task.orchestration.planning.projectTypes ||
    !(await authorizeStatic(task, candidate, review, signal))
  )
    return
  return collectGraph(task.orchestration, files, candidate, local, signal)
}

export async function projectGraph(
  state: JobState,
  files: string[],
  candidate: Candidate,
  local: DeclarationAccess,
  signal?: AbortSignal
) {
  if (!local || !hasTypeApproval(state)) throw Error('未取得本次项目类型检查授权')
  return collectGraph(state, files, candidate, local, signal)
}

// Separate from the execution grant. Preview reads apply only to one existing
// review candidate, never an arbitrary file list, new attempt or replacement.
export async function previewGraph(
  state: JobState,
  receipt: {
    subjectHash: string
    planVersion: number
    planHash: string
    baselineHash: string
    workspaceIdentity: string
    reviewedProjectTypes: true
  },
  local: DeclarationAccess,
  signal: AbortSignal
) {
  if (
    !local ||
    !state.planning?.native ||
    !state.planning.conversationExecution ||
    state.status !== 'awaiting_merge_approval' ||
    receipt.reviewedProjectTypes !== true ||
    receipt.planHash !== state.planHash ||
    receipt.planVersion !== state.planVersion ||
    receipt.subjectHash !== state.subjectHash ||
    receipt.baselineHash !== state.project?.nativeBase?.baselineHash ||
    receipt.workspaceIdentity !== state.project.workspaceIdentity
  )
    throw Error('草稿或类型检查授权已变化')
  const files = state.project.files.filter((f) => /\.[cm]?[jt]sx?$/i.test(f))
  return { files, graph: await collectGraph(state, files, state.documents, local, signal) }
}

async function collectGraph(
  state: JobState,
  files: string[],
  candidate: Candidate,
  local: Reader,
  signal?: AbortSignal
) {
  const graph: ProjectGraph = {
    modules: new Map(),
    node: false,
    compiler: false,
    limited: false,
    libraries: { react: false, icons: false, zod: false, openui: false, vite: false },
  }
  const roots = new Set([...files, ...(state.project.references ?? [])])
  let bytes = 4 * 1024 * 1024
  const walk: Walk = {
    graph,
    local,
    signal,
    queue: await collectRoots(state, roots, candidate, local),
    // Other planned files are not necessarily staged in this node. Let an
    // original import resolve those siblings from the pinned snapshot, but
    // never substitute the old version for a changed or deleted document.
    seen: new Set([...roots, ...Object.keys(candidate), ...Object.keys(state.documents ?? {})].map(pathKey)),
    tried: new Set(),
    reserve(size) {
      if (size > bytes) {
        graph.limited = true
        return false
      }
      bytes -= size
      return true
    },
  }
  for (const input of walk.queue) {
    signal?.throwIfAborted()
    await walkSource(walk, input, state, candidate)
    if (graph.limited) break
  }
  return graph
}
