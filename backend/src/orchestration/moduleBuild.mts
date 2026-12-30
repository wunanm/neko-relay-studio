import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { JobState } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { required } from '../required.mts'
import { nodeEntry as entry } from './adapterCatalog.mts'

const requireBackend = createRequire(import.meta.url)

const extensions = ['', '.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.mts', '.cts', '.json', '.css']
const bare = /^(?:node:)?(?:@[\w.-]+\/)?[\w-][\w./-]*$/
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
function loader(file: string) {
  const ext = path.posix.extname(file).toLowerCase().slice(1)
  if (['ts', 'tsx', 'jsx', 'json', 'css'].includes(ext)) return ext
  if (['mts', 'cts'].includes(ext)) return 'ts'
  if (['js', 'mjs', 'cjs'].includes(ext)) return 'js'
  return 'text'
}

// Only in-memory files can be resolved. Neither package scripts nor a project's
// compiler configuration, plugins or node_modules run inside this build.

export async function buildModules(
  files: Record<string, unknown>,
  targets: string[],
  signal?: AbortSignal,
  {
    isolated = false,
    previous,
    access,
    local,
  }: {
    isolated?: boolean
    previous?: Record<string, string>
    local?: Pick<NonNullable<ReturnType<typeof import('./exploration.mts').nativeBuildAccess>>, 'read'>
    access?: ReturnType<typeof import('./exploration.mts').discoveryAccess>
  } = {}
): Promise<{
  status: string
  exitCode: number
  entries: string[]
  program?: string
  compiler?: string
  modules?: number
  partial?: boolean
  external?: string[]
  warnings?: string[]
  outputs?: { name: string; bytes: number; sha256: string }[]
  detail?: string
  failure?: { summary: string; paths: string[] }
}> {
  const roots = targets.filter((f) => entry.test(f) && Object.hasOwn(files, f))
  const external = new Set<string>()
  // A conversation snapshot only includes the authorized files. Ask esbuild
  // for the original imports without loading any files from the target project.
  // An added relative import must still resolve in the new snapshot.
  const unchanged = new Map<string, Promise<Set<string>>>()
  let partial = false
  async function baselineImports(file: string) {
    const body = previous?.[file] ?? imported.get(file)
    if (typeof body !== 'string' || !entry.test(file)) return new Set<string>()
    const esbuild = requireBackend('esbuild')
    const original = await esbuild.build({
      stdin: { contents: body, loader: loader(file) },
      bundle: true,
      write: false,
      tsconfigRaw: '{}',
      platform: 'neutral',
      format: 'esm',
      logLevel: 'silent',
      outdir: 'out',
      metafile: true,
      external: ['*'],
      treeShaking: false,
    })
    return new Set<string>(
      original.metafile.inputs['<stdin>'].imports.map((item: { path: string }) => item.path)
    )
  }
  async function canExternalize(base: string, args: { importer: string; path: string }) {
    if (previous && !isolated && !access && !base.startsWith('../') && !path.posix.isAbsolute(base)) {
      let paths = unchanged.get(args.importer)
      if (!paths) {
        paths = baselineImports(args.importer).catch(() => new Set<string>())
        unchanged.set(args.importer, paths)
      }
      return (await paths).has(args.path)
    }
    return false
  }
  const imported = new Map<string, string>()
  let importedBytes = 0
  async function available(file: string, importer: string) {
    if (Object.hasOwn(files, file) || imported.has(file)) return true
    // Local-only resolution is limited to direct sibling imports of approved inputs.
    const reader =
      access ??
      (!isolated &&
      Object.hasOwn(files, importer) &&
      path.posix.dirname(file) === path.posix.dirname(importer)
        ? local
        : undefined)
    if (!reader || file.startsWith('../') || path.posix.isAbsolute(file)) return false
    const body = await reader.read(file)
    if (body === undefined) return false
    if (!imported.has(file)) {
      importedBytes += Buffer.byteLength(body)
      if (imported.size >= 64 || importedBytes > 1024 * 1024)
        throw Error('只读依赖超出 64 个模块或 1 MiB 限制。')
      imported.set(file, body)
    }
    return true
  }
  const fail = (summary: string, paths: string[] = []) => ({
    status: 'failed',
    exitCode: 1,
    entries: roots,
    failure: { summary: summary.slice(0, 1000), paths },
    external: [...external].sort(),
  })
  if (!roots.length) return fail('还没有可构建的 JS、TS、JSX、TSX 或 CSS 入口。')
  // esbuild can prepend "./" to an entry that exists under the working
  // directory. Give it virtual names and resolve only the exact approved keys.
  const entryFiles = new Map<string, string>()
  const entryPoints = roots.map((file, i) => {
    const out = `entry-${i + 1}`
    const input = `./${out}`
    entryFiles.set(input, file)
    return { in: input, out }
  })
  const plugin = {
    name: 'snapshot',
    setup(build: {
      onResolve: (arg1: { filter: RegExp }, arg2: unknown) => void
      onLoad: (arg1: { filter: RegExp; namespace: string }, arg2: unknown) => void
    }) {
      build.onResolve({ filter: /.*/ }, async (args: { kind: string; path: string; importer: string }) => {
        if (args.kind === 'entry-point')
          return { path: required(entryFiles.get(args.path), 'snapshot entry'), namespace: 'snapshot' }
        if (bare.test(args.path) && !args.path.split('/').includes('..')) {
          if (isolated) return { errors: [{ text: '隔离函数不加载外部模块。' }] }
          external.add(args.path)
          return { path: args.path, external: true }
        }
        if (!/^\.{1,2}\//.test(args.path))
          return { errors: [{ text: `只能解析快照中的相对引用 ${args.path}` }] }
        const base = path.posix.join(path.posix.dirname(args.importer), args.path)
        // TypeScript sources may use the extension of their transpiled JS modules.
        const variants = [
          base,
          ...(/\.js$/.test(base) ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`] : []),
        ]
        for (const prefix of [...variants, `${base}/index`]) {
          for (const ext of extensions) {
            const file = prefix + ext
            if (await available(file, args.importer)) return { path: file, namespace: 'snapshot' }
          }
        }
        if (await canExternalize(base, args)) {
          partial = true
          external.add(args.path)
          return { path: args.path, external: true }
        }
        return { errors: [{ text: `快照中缺少 ${args.path}，请核对相对路径、交付文件与只读参考。` }] }
      })
      build.onLoad({ filter: /.*/, namespace: 'snapshot' }, ({ path: file }: { path: string }) => ({
        contents: imported.get(file) ?? files[file],
        loader: loader(file),
      }))
    },
  }
  signal?.throwIfAborted()
  try {
    const esbuild = requireBackend('esbuild')
    const result = await esbuild.build({
      entryPoints,
      bundle: true,
      write: false,
      ...(isolated ? { format: 'iife', globalName: '__neko_exports' } : { format: 'esm' }),
      platform: 'neutral',
      target: 'es2022',
      outdir: 'out',
      tsconfigRaw: '{}',
      plugins: [plugin],
      logLevel: 'silent',
      treeShaking: false,
      metafile: true,
    })
    signal?.throwIfAborted()
    return {
      status: 'passed',
      exitCode: 0,
      ...(partial ? { partial: true } : {}),
      compiler: `esbuild ${esbuild.version}`,
      entries: roots,
      ...(isolated && {
        program: result.outputFiles.find((f: { path: string }) => f.path.endsWith('.js'))?.text,
      }),
      modules: Object.keys(result.metafile.inputs).length,
      external: [...external].sort(),
      warnings: result.warnings.slice(0, 5).map((w: { text: string }) => w.text.slice(0, 240)),
      outputs: result.outputFiles.map((out: { path: string; contents: string }) => ({
        name: path.basename(out.path),
        bytes: out.contents.length,
        sha256: sha(out.contents),
      })),
    }
  } catch (e) {
    signal?.throwIfAborted()
    const errors = errorInfo(e).errors
    if (!errors?.length)
      return {
        status: 'failed',
        exitCode: 1,
        entries: roots,
        detail: '本机构建工具不可用，请检查 esbuild 安装。',
      }
    const paths = new Set<string>()
    const summary = errors
      .slice(0, 6)
      .map(({ location, text, notes }) => {
        const file = location?.file?.replace(/^snapshot:/, '')
        if (file && targets.includes(file)) paths.add(file)
        return [file && `${file}:${required(location, 'location').line}`, text, notes?.[0]?.text]
          .filter(Boolean)
          .join(' ')
      })
      .join('\n')
    return fail(summary, [...paths])
  }
}

export function integrationBuild(
  state: JobState,
  signal?: AbortSignal,
  local?: ReturnType<typeof import('./exploration.mts').nativeBuildAccess>
) {
  const { source, references, files } = state.project
  const modules = Object.fromEntries(references.map((file) => [file, source[file]]))
  const inputs = { ...modules, ...state.documents }
  for (const [f, text] of Object.entries(inputs)) if (text === null) delete inputs[f]
  if (state.project.fileOps && !files.some((f: string) => entry.test(f) && Object.hasOwn(inputs, f))) {
    // When all modified entries were removed, check surviving callers or
    // the existing approved test against the same snapshot.
    const roots = references.filter((f) => entry.test(f))
    const test = state.project.test
    if (test && !state.project.suite && source[test]) {
      inputs[test] = source[test]
      roots.push(test)
    }
    return buildModules(inputs, roots, signal)
  }
  return buildModules(
    inputs,
    files,
    signal,
    state.planning?.conversationExecution ? { previous: source, local } : {}
  )
}
