import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import type { JobRecord, JobState, TurnResult } from '../contracts.mjs'
import { normalizeRelativePath } from '../handoffBuilder.mts'
import { type NodeTest, runCompanions } from './companionChecks.mts'
import { draftReview, unsupportedRunner } from './draftReview.mts'
import { formatCheck } from './formatChecks.mts'
import { compilerApi, stageNodeTypes } from './hostTypes.mts'
import { stageLibraries } from './libraryTypes.mts'
import { type ProjectGraph, projectGraph, reviewedGraph } from './projectGraph.mts'
import { appendReviewedCheck, type LocalReview, type StaticReview } from './reviewedChecks.mts'
import { compilerApiUse, type DeclarationAccess, specifiers, typeDeclarations } from './typeDependencies.mts'

export type TargetCheck = {
  file: string
  kind: 'syntax' | 'type' | 'python' | 'companion' | 'text' | 'vue' | 'yaml'
  status?: 'passed' | 'failed' | 'partial' | 'skipped' | 'unavailable'
  contentHash?: string
  passed: boolean
  partial?: boolean
  reviewHash?: string
  testHash?: string
  receiptHash?: string
  tests?: number
  passedTests?: number
  skipped?: number
  todo?: number
  detail?: string
}
export type TargetOptions = {
  staticReview?: StaticReview
  review?: LocalReview
  protectedPaths?: string[]
  local?: DeclarationAccess
}
const digest = (body: string) => createHash('sha256').update(body).digest('hex')

export { companionDigests } from './companionChecks.mts'

function run(exe: string, args: string[], cwd: string, signal?: AbortSignal, timeout = 18000) {
  return new Promise<{ ok: boolean; output: string; code?: string | number }>((resolve) => {
    execFile(
      exe,
      args,
      {
        cwd,
        signal,
        timeout,
        windowsHide: true,
        maxBuffer: 192 * 1024,
        env: { ELECTRON_RUN_AS_NODE: '1', SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd },
      },
      (error, out, err) => resolve({ ok: !error, code: error?.code ?? undefined, output: `${out}\n${err}` })
    )
  })
}
const repo = path.resolve(import.meta.dirname, '../../..')
const tools = path.basename(repo) === '.dist-node' ? path.dirname(repo) : repo
// Use the application's pinned compiler. Ignore project plugins, tsconfigs,
// package scripts and any executable from the target repository.
async function compile(
  dir: string,
  files: string[],
  declarations: Map<string, string>,
  nodeTypes: boolean,
  signal?: AbortSignal,
  expanded?: ProjectGraph
) {
  for (const [file, body] of declarations) {
    const name = path.join(dir, normalizeRelativePath(file))
    await mkdir(path.dirname(name), { recursive: true })
    await writeFile(name, body, { flag: 'wx' })
  }
  if (nodeTypes) await stageNodeTypes(tools, dir, signal)
  if (expanded) await stageLibraries(dir, expanded.libraries, signal)
  const lib = path.join(tools, 'node_modules/typescript/lib')
  return run(
    process.execPath,
    [
      '--permission',
      `--allow-fs-read=${dir}`,
      `--allow-fs-read=${lib}`,
      path.join(lib, '_tsc.js'),
      '--pretty',
      'false',
      '--noEmit',
      '--allowJs',
      '--checkJs',
      // Missing imports inside new declarations must remain visible as partial.
      declarations.size ? '--skipDefaultLibCheck' : '--skipLibCheck',
      ...(expanded ? ['--strict', '--noUncheckedSideEffectImports'] : ['--strictNullChecks']),
      '--noUnusedLocals',
      '--target',
      expanded && nodeTypes ? 'es2024' : 'es2022',
      '--jsx',
      expanded ? 'react-jsx' : 'preserve',
      '--module',
      'esnext',
      '--moduleResolution',
      'bundler',
      '--allowImportingTsExtensions',
      '--typeRoots',
      ...(nodeTypes ? ['./node_modules/@types', '--types', 'node'] : ['./empty-types']),
      ...(expanded?.libraries.vite ? ['./node_modules/vite/client.d.ts'] : []),
      ...files.map((f) => `./${f}`),
    ],
    dir,
    signal,
    expanded ? 90000 : 18000
  )
}

// Accept an unchanged prefix, suffix, or an identical line at the same index
// in equal-length files. Never look for matching code at another location.
function sourceRanges(original: string, updated: string) {
  const before = original.split(/\r?\n/)
  const after = updated.split(/\r?\n/)
  let head = 0,
    tail = 0
  const common = Math.min(before.length, after.length)
  while (head < common && before[head] === after[head]) head++
  while (tail < common - head && before.at(-tail - 1) === after.at(-tail - 1)) tail++
  const directive = (line: string) => /\/\/\/\s*<|@ts-(?:no)?check|@ts-ignore|@ts-expect-error/i.test(line)
  if (
    before.slice(head, before.length - tail).some(directive) ||
    after.slice(head, after.length - tail).some(directive)
  )
    return
  return (row: number) => {
    if (row < 1 || row > after.length) return
    if (row <= head) return row
    if (row > after.length - tail) return row - after.length + before.length
    if (before.length === after.length && before[row - 1] === after[row - 1]) return row
  }
}

// A named import may shift the module literal. Compare its exact missing
// module message, file, order and multiplicity, independent of coordinates.
function normalizeMissingImports(output: string) {
  return output
    .replaceAll('\r\n', '\n')
    .replace(/^(.+?)\(\d+,\d+\)(: error TS2307: Cannot find module .*)$/gm, '$1$2')
}

function baselineDiagnostics(
  output: string,
  files: string[],
  project: JobState['project'],
  dependencies: ReadonlyMap<string, string>,
  candidate: NonNullable<TurnResult['files']>
) {
  const sources = new Map(
    files.map((file) => {
      return [file, sourceRanges(project.source[file], candidate[file] ?? '')] as const
    })
  )
  const lines = output.split(/\r?\n/)
  for (const [i, line] of lines.entries()) {
    if (!line.includes('error TS')) continue
    const match = /^(.+?)\((\d+)(,\d+\): error TS\d+:.*)$/.exec(line)
    if (!match) return
    const name = match[1].replaceAll('\\', '/')
    // A frozen dependency has identical bytes in both trees. Keep diagnostics
    // verbatim so the full comparison below still catches any changed result.
    if (dependencies.has(name)) continue
    const file = sources.get(name)
    if (!file) return
    if (/^,\d+\): error TS2307: Cannot find module /.test(match[3])) continue
    const oldRow = file(Number(match[2]))
    if (!oldRow) return
    lines[i] = `${match[1]}(${oldRow}${match[3]}`
  }
  return normalizeMissingImports(lines.join('\n'))
}

async function stageReferences(dir: string, project: JobState['project'], files: string[]) {
  for (const ref of project.references ?? []) {
    if (files.includes(ref) || !/\.[cm]?[jt]sx?$/i.test(ref)) continue
    const source = project.source[ref]
    if (typeof source !== 'string' || project.baseline[ref] !== digest(source))
      throw Error('只读引用与基线不一致')
    const name = path.join(dir, normalizeRelativePath(ref))
    await mkdir(path.dirname(name), { recursive: true })
    await writeFile(name, source, { flag: 'wx' })
  }
}
// Only return a host-owned explanation and coordinates. Compiler lines can contain
// local paths or text from modules outside the member's authorized scope.
function typeIssue(code: string, line: string, column: string) {
  const hints: Record<string, string> = {
    '6133': '声明未被使用。检查是否改了调用处却遗漏原有函数，优先复用现有实现，移除自己新引入的冗余声明。',
    '6192': '此导入中的成员均未使用，核对实际引用。',
    '6196': '该类型声明已不再使用，核对授权范围内的改动。',
    '2304': '该名称未声明。核对标记位置的变量、函数或 JSX 组件是否已导入。优先复用当前模块已有的符号。',
    '2339':
      '该类型没有此属性。先核对字段名和接口声明。若涉及联合类型，直接用 typeof 原值做类型收窄，再访问属性。',
    '2345': '实参类型与参数声明不符。核对入参类型及可空分支。',
    '2322': '赋值与声明的类型不兼容。核对返回值、字段及可空分支。',
    '18048': '值可能为 undefined。请先检查该字段是否存在，再访问属性或调用方法，勿用非空断言跳过检查。',
    '18047': '值可能为 null。请先处理空值分支，再访问属性或调用方法。',
    '2532': '对象可能为 undefined。请先检查可选对象是否存在，再使用该对象。',
    '18046':
      '值的类型为 unknown。先检查原值类型。若守卫调用抛错助手后仍未缩窄，可在失败分支直接 throw、return 抛错调用，或用显式返回 never 的函数声明。不要用 any 跳过检查。',
    '2367': '比较两边的类型没有交集。按实际返回类型核对取值和断言，避免强制类型转换。',
    '2550': '当前 ES2022 类型库缺少此方法。请按目标运行环境选择受支持的等价写法，保留原有边界语义。',
    '2554': '调用参数数量不符合函数签名。',
  }
  return `TS${code} (${line},${column})${hints[code] ? ` ${hints[code]}` : ''}`
}
async function localTypeProfile(
  files: string[],
  project: JobState['project'],
  candidate: NonNullable<TurnResult['files']>,
  declarations: Map<string, string>
) {
  const inputs = [...files, ...(project.references ?? []), ...declarations.keys()]
  let nodeTypes = false
  let compilerTypes = false
  let canStage = true
  for (const file of inputs) {
    const body = candidate[file] ?? project.source?.[file] ?? declarations.get(file)
    if (typeof body !== 'string' || !/\.[cm]?[jt]sx?$/i.test(file)) continue
    nodeTypes ||= (await specifiers(file, body)).some(isBuiltin)
    const usage = await compilerApiUse(file, body)
    if (usage === 'unknown') canStage = false
    if (usage !== 'type') continue
    const original = declarations.get(file) ?? project.source?.[file]
    if (
      typeof original !== 'string' ||
      (!declarations.has(file) && digest(original) !== project.baseline?.[file]) ||
      (body !== original && (await compilerApiUse(file, original)) !== 'type')
    )
      canStage = false
    compilerTypes = true
  }
  compilerTypes &&= canStage
  return { node: nodeTypes, compiler: compilerTypes }
}

function typeSuccess(
  report: TargetCheck,
  nodeTypes: boolean,
  compilerTypes: boolean,
  expanded?: ProjectGraph
): TargetCheck {
  if (expanded) {
    if (expanded.limited)
      return {
        ...report,
        status: 'partial',
        passed: false,
        partial: true,
        detail: '项目静态依赖超过检查上限。',
      }
    const count = expanded.modules.size - Number(compilerTypes)
    return { ...report, detail: `已按授权快照严格检查，补充 ${count} 份项目依赖，使用宿主声明，未运行代码。` }
  }
  const hosts = [nodeTypes && 'Node', compilerTypes && 'esbuild'].filter(Boolean)
  return hosts.length ? { ...report, detail: `按宿主 ${hosts.join('、')} 类型声明检查，未运行代码` } : report
}

export async function checkTypes(
  dir: string,
  files: string[],
  task: JobRecord,
  candidate: NonNullable<TurnResult['files']>,
  scratch: Scratch,
  signal?: AbortSignal,
  local?: DeclarationAccess,
  preview?: ProjectGraph
): Promise<TargetCheck> {
  const project = task.orchestration.project
  await stageReferences(dir, project, files)
  let expanded = preview
  if (!expanded && task.orchestration.planning.projectTypes) {
    try {
      expanded = await projectGraph(task.orchestration, files, candidate, local, signal)
    } catch {
      return {
        file: files[0],
        kind: 'type',
        status: 'unavailable',
        passed: false,
        detail: '项目快照或本次类型检查授权不可用，请重新核对计划。',
      }
    }
  }
  const declarations = expanded?.modules ?? (await typeDeclarations(task.orchestration, files, local, signal))
  const { node: nodeTypes, compiler: compilerTypes } =
    expanded ?? (await localTypeProfile(files, project, candidate, declarations))
  if (compilerTypes) declarations.set('node_modules/esbuild/index.d.ts', await compilerApi(tools))
  const result = await compile(dir, files, declarations, nodeTypes, signal, expanded)
  const report: TargetCheck = { file: files[0], kind: 'type', passed: result.ok }
  if (result.ok) return typeSuccess(report, nodeTypes, compilerTypes, expanded)
  const lines = result.output.split(/\r?\n/).filter((l) => l.includes('error TS'))
  const framework = unsupportedRunner(task, files, lines)
  if (framework) return { ...report, detail: framework }
  // Unprovided declarations and packages remain outside the snapshot.
  // Do not describe a partial compilation as a whole-project success.
  const missing =
    /error TS(?:2307|7016|2580|2503|2688|2792|2875|2591|2593):|error TS2304: Cannot find name '(?:process|__dirname|__filename|Buffer|require|module|global|setImmediate)'/
  // A host-only declaration may itself depend on unavailable ambient types.
  // Never attribute its coordinates to a candidate or hide an actual edit error.
  const incomplete = (line: string) => {
    if (missing.test(line)) return true
    if (expanded) return false
    const origin = /^(.+?)\(\d+,\d+\): error TS/.exec(line)?.[1]
    return origin !== undefined && declarations.has(origin.replaceAll('\\', '/'))
  }
  const fail = lines.find((line) => !incomplete(line))
  if (!fail && lines.length && [1, 2].includes(Number(result.code)))
    return { ...report, passed: false, partial: true, status: 'partial', detail: '缺少依赖或类型声明' }
  // An incomplete snapshot can cause secondary errors even in untouched code.
  // Compare with the authorized baseline in a separate directory only when a
  // declaration is missing. An edited diagnostic line or a new error still fails.
  if (
    fail &&
    [1, 2].includes(Number(result.code)) &&
    (lines.some(incomplete) || !!expanded) &&
    files.every(
      (file) =>
        typeof project.source?.[file] === 'string' &&
        digest(project.source[file]) === project.baseline?.[file]
    )
  ) {
    const diagnostics = baselineDiagnostics(result.output, files, project, declarations, candidate)
    const original =
      diagnostics &&
      (await scratch(async (base) => {
        for (const file of files) {
          const name = path.join(base, normalizeRelativePath(file))
          await mkdir(path.dirname(name), { recursive: true })
          await writeFile(name, project.source[file], { flag: 'wx' })
        }
        await stageReferences(base, project, files)
        return compile(base, files, declarations, nodeTypes, signal, expanded)
      }))
    if (original && original.code === result.code && normalizeMissingImports(original.output) === diagnostics)
      return {
        ...report,
        partial: true,
        status: 'partial',
        detail: expanded ? '原始快照中已有相同诊断，未能完整通过。' : '缺少依赖，类型诊断与原始快照相同',
      }
  }
  const location = fail?.match(/^(.+?)\((\d+),(\d+)\): error TS(\d+):/)
  const file = files.find((f) => f === location?.[1]?.replaceAll('\\', '/')) ?? files[0]
  if (expanded && !location)
    return { ...report, status: 'unavailable', detail: '项目类型检查未完成，请检查编译资源和检查范围。' }
  if (expanded && location && !files.includes(location[1].replaceAll('\\', '/')))
    return { ...report, detail: '项目依赖出现类型错误，请检查改动对现有调用方的影响。' }
  return {
    ...report,
    file,
    detail: location ? typeIssue(location[4], location[2], location[3]) : '类型检查未完成',
  }
}
type Scratch = <T>(run: (dir: string) => Promise<T>) => Promise<T>
async function reviewChanges(
  task: JobRecord,
  files: NonNullable<TurnResult['files']>,
  changed: string[],
  reports: TargetCheck[]
) {
  for (const file of changed) {
    const advice = await draftReview(task, file, files[file] ?? '')
    if (advice) reports.push(advice)
  }
}

function runtimeFloor(name: string, project: JobState['project']) {
  if (!/\.ya?ml$/i.test(name)) return
  let floor: string | undefined
  for (const file of project.references ?? []) {
    if (!/(?:^|\/)package\.json$/.test(file)) continue
    const body = project.source?.[file]
    if (typeof body !== 'string' || project.baseline?.[file] !== digest(body)) continue
    try {
      const version = JSON.parse(body)?.engines?.node
      const min =
        typeof version === 'string' && /^>=\s*(\d{1,3}(?:\.\d{1,3}){0,2})$/.exec(version.trim())?.[1]
      if (min && (!floor || Number(min.split('.')[0]) > Number(floor.split('.')[0]))) floor = min
    } catch {
      // Malformed or non-literal requirements are unknown.
    }
  }
  return floor
}

export async function verifyTargeted(
  task: JobRecord,
  result: TurnResult,
  scratch: Scratch,
  nodeTest: NodeTest,
  signal?: AbortSignal,
  python?: string,
  fileOptions?: TargetOptions
): Promise<TurnResult> {
  const state = task.orchestration
  if (!state.planning?.conversationExecution || !result.files || result.status !== 'succeeded') return result
  const files = result.files
  const changed = Object.keys(files).filter((name) => typeof files[name] === 'string')
  const reports: TargetCheck[] = changed.map((file) => {
    const check = result.checks?.find((c) => c.file === file)
    return { file, kind: check ? 'syntax' : 'text', passed: check?.passed ?? true }
  })
  for (const file of changed) {
    if (/\.(?:vue|ya?ml)$/i.test(file))
      reports.push(
        await formatCheck(
          file,
          files[file] ?? '',
          state.project.baseline?.[file] === null ? reports : undefined,
          runtimeFloor(file, state.project),
          task
        )
      )
    if (/\.py$/i.test(file) && (!python || !path.isAbsolute(python)))
      reports.push({
        file,
        kind: 'python',
        status: 'unavailable',
        passed: false,
        detail: '未配置受信 Python 解释器',
      })
  }
  const hasCompiler = state.recon?.detectedRunners.includes('tsc')
  const typed = changed.filter(
    (f) => /\.(?:[cm]?ts|tsx)$/i.test(f) || (hasCompiler && /\.[cm]?jsx?$/i.test(f))
  )
  const py = changed.filter((f) => /\.py$/i.test(f))
  try {
    if (typed.length || (py.length && python))
      await scratch(async (dir) => {
        for (const f of [...typed, ...py]) {
          const name = path.join(dir, normalizeRelativePath(f))
          await mkdir(path.dirname(name), { recursive: true })
          await writeFile(name, files[f] ?? '', { flag: 'wx' })
        }
        if (typed.length) {
          const local = fileOptions?.local
          const preview = await reviewedGraph(task, typed, files, local, signal, fileOptions?.staticReview)
          const type = await checkTypes(dir, typed, task, files, scratch, signal, local, preview)
          if (type.passed || type.partial) for (const file of typed) reports.push({ ...type, file })
          else reports.push(type)
        }
        if (python && path.isAbsolute(python))
          for (const file of py) {
            const runPython = await run(
              python,
              ['-I', '-S', '-m', 'py_compile', path.join(dir, file)],
              dir,
              signal
            )
            reports.push({ file, kind: 'python', passed: runPython.ok })
          }
      })
    await reviewChanges(task, files, changed, reports)
    await runCompanions(task, files, changed, reports, nodeTest, signal, fileOptions)
    await appendReviewedCheck(task, files, reports, fileOptions?.review, signal)
  } catch {
    reports.push({
      file: changed[0] ?? '',
      kind: 'text',
      passed: false,
      status: 'unavailable',
      detail: '检查中断或验证资料已更改',
    })
  }
  for (const check of reports) {
    check.status ??= check.passed ? 'passed' : 'failed'
    check.contentHash = digest(files[check.file] ?? '')
  }
  const failed = reports.find((c) => c.status === 'failed' || c.status === 'unavailable')
  if (!failed) return { ...result, targetChecks: reports }
  return {
    ...result,
    targetChecks: reports,
    status: 'failed',
    reason:
      failed.status === 'unavailable'
        ? 'CHECK_UNAVAILABLE'
        : failed.kind === 'companion'
          ? 'TEST_FAILED'
          : failed.kind === 'type'
            ? 'TYPE_CHECK_FAILED'
            : failed.kind === 'text'
              ? 'DRAFT_CHECK_FAILED'
              : 'INVALID_SYNTAX',
    checks: [...(result.checks ?? []), { file: failed.file, passed: false }],
  }
}
