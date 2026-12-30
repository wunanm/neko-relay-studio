import path from 'node:path'
import { excludedPath, executionTier } from '../../../packages/protocol/index.mts'
import type { JobRecord, JobState, TestReceipt, TurnResult } from '../contracts.mjs'
import { channelFileAllowed } from '../workspaceFilePolicy.mts'
import { browserCompiler } from './formatChecks.mts'
import { testDigest as digest, implementation, readTest, selectedTest } from './selectedCompanion.mts'
import type { TargetCheck } from './targetedChecks.mts'

type Options = { protectedPaths?: string[] }
const extensions = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts']
function eligible(state: JobState, test: string) {
  const { project, planning } = state
  return (
    channelFileAllowed(test) &&
    executionTier(test) === 1 &&
    !excludedPath(test, [
      ...project.files,
      ...(project.references ?? []),
      ...(planning.references ?? []),
      ...(planning.forbiddenPaths ?? []),
    ])
  )
}

type Import = {
  type: string
  importKind?: string
  specifiers?: { importKind?: string }[]
  source?: { value?: string }
}
type Parser = { babelParse(text: string, options: object): { program: { body: Import[] } } }

// Extension fallback is restricted to an explicit runtime import of this very
// file. No workspace scan, dynamic resolution, aliases, plugins or text search.
async function imports(body: string, file: string) {
  try {
    const parser = (await browserCompiler()) as Parser
    const tree = parser.babelParse(body, { sourceType: 'module', plugins: ['typescript'] })
    return tree.program.body.some(
      (node) =>
        node.type === 'ImportDeclaration' &&
        node.importKind !== 'type' &&
        (!node.specifiers?.length || node.specifiers.some((s) => s.importKind !== 'type')) &&
        node.source?.value === `./${path.posix.basename(file)}`
    )
  } catch {
    return false
  }
}

function peers(file: string, ext: string) {
  const base = file.slice(0, file.lastIndexOf('.'))
  return [`${base}.test.${ext}`, `${base}.spec.${ext}`]
}

async function discover(task: JobRecord, file: string, options: Options) {
  const state = task.orchestration
  const ext = file.slice(file.lastIndexOf('.') + 1)
  const read = (name: string) =>
    eligible(state, name) ? readTest(task.workspacePath, name, options).catch(() => undefined) : undefined
  let found: { name: string; hash: string } | undefined
  for (const name of peers(file, ext)) {
    const body = await read(name)
    if (body === undefined) continue
    if (found) return
    found = { name, hash: digest(body) }
  }
  if (found) return found
  for (const variant of extensions) {
    if (variant === ext.toLowerCase()) continue
    for (const name of peers(file, variant)) {
      const body = await read(name)
      if (body === undefined || !(await imports(body, file))) continue
      if (found) return
      found = { name, hash: digest(body) }
    }
  }
  return found
}

// Only identities enter the approved snapshot. Tests stay out of model prompts.
export async function companionDigests(task: JobRecord, options: Options) {
  const { project, planning } = task.orchestration
  if (!planning?.conversationExecution || !planning.runCompanion) return
  if (planning.companionTest) {
    const test = await selectedTest(task, options, false)
    return { [test.path]: test.hash }
  }
  const tests: Record<string, string> = {}
  for (const file of project.files.slice(0, 3)) {
    if (!implementation(file) || excludedPath(file, planning.forbiddenPaths ?? [])) continue
    const found = await discover(task, file, options)
    if (found) tests[found.name] = found.hash
  }
  return tests
}

export type NodeTest = (
  state: JobState,
  signal: AbortSignal | undefined,
  local: never[],
  subject: string
) => Promise<TestReceipt>

function snapshotModules(state: JobState, files: NonNullable<TurnResult['files']>) {
  const { project } = state
  // Stage only approved production modules and this one immutable test. An
  // additional generated test must not run transitively via an imported path.
  const source: Record<string, string> = {}
  const documents: JobState['documents'] = {}
  for (const name of [...project.files, ...(project.references ?? [])]) {
    if (
      !implementation(name) ||
      project.baseline[name] === null ||
      excludedPath(name, state.planning.forbiddenPaths ?? [])
    )
      continue
    if (
      state.planning.companionTest &&
      (typeof project.source[name] !== 'string' || digest(project.source[name]) !== project.baseline[name])
    )
      continue
    if (Object.hasOwn(project.source, name)) source[name] = project.source[name]
    if (!project.files.includes(name)) continue
    const text = Object.hasOwn(files, name) ? files[name] : state.documents[name]
    if (text === null) delete source[name]
    else if (typeof text === 'string') documents[name] = text
  }
  return { documents, source }
}

async function runOne(
  task: JobRecord,
  files: NonNullable<TurnResult['files']>,
  file: string,
  nodeTest: NodeTest,
  signal: AbortSignal | undefined,
  options?: Options
): Promise<TargetCheck> {
  const state = task.orchestration
  const { project } = state
  const base = { file, kind: 'companion' as const, passed: false }
  const skip = (detail: string): TargetCheck => ({ ...base, status: 'skipped', detail })
  if (!implementation(file)) return skip('仅执行已有实现模块获准的配套测试，本次生成或修改的测试不会运行')
  if (state.planning.companionTest) {
    const approved = await selectedTest(task, options, true).catch(() => undefined)
    if (!approved)
      return { ...base, status: 'unavailable', detail: '所选测试文件、计划或工作区已变化，未执行配套测试。' }
    if (approved.subject !== file) return skip('所选测试没有直接导入此文件。')
    return runApproved(
      state,
      files,
      file,
      approved.path,
      approved.hash,
      approved.body,
      nodeTest,
      signal,
      approved.localModules
    )
  }
  const approved = Object.entries(project.companions ?? {}).filter(([test]) => {
    const ext = path.posix.extname(test).slice(1)
    return extensions.includes(ext.toLowerCase()) && peers(file, ext).includes(test) && eligible(state, test)
  })
  const exact = approved.filter(([test]) => path.posix.extname(test) === path.posix.extname(file))
  const matches = exact.length ? exact : approved
  if (matches.length !== 1) return skip('未匹配到唯一的已授权同目录同名测试，不会自动执行其他测试')
  const [[test, hash]] = matches
  const body = options && (await readTest(task.workspacePath, test, options).catch(() => undefined))
  if (body === undefined || digest(body) !== hash)
    return { ...base, detail: '原始测试文件已变化或无法核验，已停止执行' }
  if (path.posix.extname(test) !== path.posix.extname(file) && !(await imports(body, file)))
    return skip('不同扩展名的同名测试未明确引用本次改动的模块')

  return runApproved(state, files, file, test, hash, body, nodeTest, signal)
}

async function runApproved(
  state: JobState,
  files: NonNullable<TurnResult['files']>,
  file: string,
  test: string,
  hash: string,
  body: string,
  nodeTest: NodeTest,
  signal?: AbortSignal,
  localModules?: Record<string, string>
): Promise<TargetCheck> {
  const { project } = state
  const base = { file, kind: 'companion' as const, passed: false }
  const skip = (detail: string): TargetCheck => ({
    ...base,
    status: state.planning.companionTest ? 'unavailable' : 'skipped',
    detail,
  })
  const { documents, source } = snapshotModules(state, files)
  Object.assign(source, localModules)
  source[test] = body
  if (!Object.hasOwn(documents, file)) return skip('缺少当前实现文件，未执行配套测试')
  const receipt = await nodeTest(
    {
      ...state,
      documents,
      project: {
        ...project,
        test,
        directoryOps: [],
        source,
        baseline: { ...project.baseline, [test]: hash },
      },
    },
    signal,
    [],
    file
  )
  if (receipt.testHash !== hash) return { ...base, detail: '配套测试回执与已批准的测试文件不一致' }
  if (receipt.status === 'skipped') return skip(receipt.detail ?? '未确认执行覆盖')
  const tests = receipt.tests ?? 0
  const passedTests = receipt.passed ?? 0
  const skipped = receipt.skipped ?? 0
  const todo = receipt.todo ?? 0
  const valid =
    receipt.status === 'passed' &&
    passedTests > 0 &&
    passedTests + skipped + todo === tests &&
    (!state.policy.automation || passedTests === tests)
  return {
    ...base,
    passed: valid && passedTests === tests,
    ...(valid && passedTests < tests && { status: 'partial', partial: true }),
    ...(state.planning.companionTest && { detail: `已在隔离副本运行 ${test}` }),
    ...(!valid && { detail: receipt.detail ?? '配套测试未通过' }),
    tests,
    passedTests,
    skipped,
    todo,
  }
}

export async function runCompanions(
  task: JobRecord,
  files: NonNullable<TurnResult['files']>,
  changed: string[],
  reports: TargetCheck[],
  nodeTest: NodeTest,
  signal: AbortSignal | undefined,
  fileOptions?: Options
) {
  const { planning } = task.orchestration
  if (!planning?.conversationExecution || !planning.runCompanion) return
  for (const file of changed) {
    if (reports.some((c) => !c.passed && !c.partial && c.status !== 'skipped')) {
      reports.push({ file, kind: 'companion', passed: false, status: 'skipped', detail: '前置检查未通过' })
      continue
    }
    reports.push(await runOne(task, files, file, nodeTest, signal, fileOptions))
  }
}
