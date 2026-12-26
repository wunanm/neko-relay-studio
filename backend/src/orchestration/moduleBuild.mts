import { required } from '../required.mjs'
import type { JobState } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mjs'
import { nodeEntry as entry } from './adapterCatalog.mjs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'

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
    access,
  }: { isolated?: boolean; access?: ReturnType<typeof import('./exploration.mjs').discoveryAccess> } = {}
): Promise<{
  status: string
  exitCode: number
  entries: string[]
  program?: string
  compiler?: string
  modules?: number
  external?: string[]
  warnings?: string[]
  outputs?: { name: string; bytes: number; sha256: string }[]
  detail?: string
  failure?: { summary: string; paths: string[] }
}> {
  const roots = targets.filter((f) => entry.test(f) && Object.hasOwn(files, f))
  const external = new Set<string>()
  const imported = new Map()
  let importedBytes = 0
  async function available(file: string) {
    if (Object.hasOwn(files, file) || imported.has(file)) return true
    if (!access) return false
    const body = await access.read(file)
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
  const plugin = {
    name: 'snapshot',
    setup(build: {
      onResolve: (arg1: { filter: RegExp }, arg2: unknown) => void
      onLoad: (arg1: { filter: RegExp; namespace: string }, arg2: unknown) => void
    }) {
      build.onResolve({ filter: /.*/ }, async (args: { kind: string; path: string; importer: string }) => {
        if (args.kind === 'entry-point') return { path: args.path, namespace: 'snapshot' }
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
            if (await available(file)) return { path: file, namespace: 'snapshot' }
          }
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
      entryPoints: roots.map((input, i) => ({ in: input, out: `entry-${i + 1}` })),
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

export function integrationBuild(state: JobState, signal?: AbortSignal) {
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
  return buildModules(inputs, files, signal)
}
