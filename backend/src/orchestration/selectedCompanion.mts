import { isBuiltin } from 'node:module'
import path from 'node:path'
import { excludedPath, executionTier, validCompanionPath } from '../../../packages/protocol/index.mts'
import type { JobRecord, JobState, PlanningSettings } from '../contracts.mjs'
import { channelFileAllowed } from '../workspaceFilePolicy.mts'
import { companionModules, readTest, testDigest } from './companionModules.mts'
import { browserCompiler } from './formatChecks.mts'
import { workspaceIdentity } from './incremental.mts'
import { hasTestApproval } from './localReview.mts'
import { safeReconPath } from './recon.mts'

type Options = { protectedPaths?: string[] }
type Stamp = NonNullable<PlanningSettings['companionTest']>

export { readTest, testDigest }
export const implementation = (file: string) =>
  /\.[cm]?[jt]s$/i.test(file) &&
  !/\.(?:test|spec|d)\./i.test(file) &&
  channelFileAllowed(file) &&
  executionTier(file) === 1

function reject(code: string, message: string, status = 403): never {
  throw Object.assign(new Error(message), { code, status })
}

function permitted(state: JobState, name: string) {
  const { planning, project } = state
  return (
    planning?.conversationExecution &&
    planning.runCompanion === true &&
    !planning.draftUnit &&
    validCompanionPath(name) &&
    channelFileAllowed(name) &&
    safeReconPath(name) &&
    !excludedPath(name, [
      ...(planning.files ?? []),
      ...(planning.references ?? []),
      ...(planning.forbiddenPaths ?? []),
      ...(project?.files ?? []),
      ...(project?.references ?? []),
    ])
  )
}

// This is an explicit user selection, independent of task text and model output.
// Pin only a digest and the path for review. Never put the test in the prompt.
export async function bindLocalChecks(
  task: JobRecord,
  input: { companionTest?: string; reviewCompanionImports?: boolean; projectTypes?: boolean },
  options: Options
) {
  if (input.reviewCompanionImports && !input.companionTest)
    reject('COMPANION_APPROVAL', '请先选择一份已有测试。')
  if (input.companionTest === undefined && input.projectTypes === undefined) return
  const s = task.orchestration,
    p = s.planning
  const identity = await workspaceIdentity(task.workspacePath)
  if (input.projectTypes !== undefined) {
    if (!p.conversationExecution || !p.native || input.projectTypes !== true)
      reject('PROJECT_TYPES_APPROVAL', '项目类型检查需要在桌面端启用原生工作区。')
    p.projectTypes = true
  }
  if (input.companionTest !== undefined) {
    const name = input.companionTest
    if (!permitted(s, name))
      reject('COMPANION_APPROVAL', '请选择已有的独立配套测试，不能执行只读、禁用或待改文件。')
    const body = await readTest(task.workspacePath, name, options).catch(() => undefined)
    if (!body) reject('COMPANION_APPROVAL', '未找到可安全读取的已有测试文件，请核对相对路径。')
    const stamp: Stamp = { path: name, hash: testDigest(body) }
    if (input.reviewCompanionImports === true) {
      const modules = await companionModules(task, stamp, body, options, true)
      if (Object.keys(modules).length)
        stamp.modules = Object.entries(modules).map(([path, source]) => ({ path, hash: testDigest(source) }))
    }
    p.companionTest = stamp
  }
  if (identity !== (await workspaceIdentity(task.workspacePath)))
    reject('WORKSPACE_CHANGED', '项目目录已变化。', 409)
  p.reviewRoot = identity
}

type Syntax = {
  type: string
  source?: { value?: string }
  importKind?: string
  exportKind?: string
  specifiers?: { importKind?: string }[]
  declarations?: { init?: Syntax }[]
  expression?: Syntax
  callee?: { type: string; name?: string }
  arguments?: { type: string; value?: string }[]
}
type Parser = { babelParse(body: string, options: object): { program: { body: Syntax[] } } }

// Exact direct value imports only, with no module search or execution. A
// CommonJS import is eligible only as a direct, top-level literal require.
function imports(node: Syntax) {
  if (
    node.type === 'ImportDeclaration' &&
    node.importKind !== 'type' &&
    (!node.specifiers?.length || node.specifiers.some((s) => s.importKind !== 'type'))
  )
    return [node.source?.value]
  const calls =
    node.type === 'VariableDeclaration'
      ? node.declarations?.map((d) => d.init)
      : node.type === 'ExpressionStatement'
        ? [node.expression]
        : []
  return (calls ?? []).flatMap((c) =>
    c?.type === 'CallExpression' &&
    c.callee?.type === 'Identifier' &&
    c.callee.name === 'require' &&
    c.arguments?.length === 1 &&
    c.arguments[0].type === 'StringLiteral'
      ? [c.arguments[0].value]
      : []
  )
}

function requestPath(name: string, file: string) {
  const relative = path.posix.relative(path.posix.dirname(name), file)
  return relative.startsWith('../') ? relative : `./${relative}`
}

async function inspect(task: JobRecord, test: Stamp, body: string) {
  const { project, planning } = task.orchestration
  const parser = (await browserCompiler()) as Parser
  const tree = parser.babelParse(body, { sourceType: 'unambiguous', plugins: ['typescript'] })
  const values = tree.program.body.flatMap(imports)
  const staged = (file: string) =>
    implementation(file) &&
    !excludedPath(file, planning.forbiddenPaths ?? []) &&
    typeof project.source?.[file] === 'string' &&
    project.baseline[file] === testDigest(project.source[file])
  const matches = project.files.filter(
    (file) => staged(file) && values.includes(requestPath(test.path, file))
  )
  if (matches.length !== 1) reject('COMPANION_SCOPE', '所选测试必须直接导入本轮唯一一个已有实现文件。')
  const permittedImports = new Set(
    [...project.files, ...(project.references ?? [])]
      .filter(staged)
      .map((file) => requestPath(test.path, file))
  )
  for (const module of test.modules ?? []) permittedImports.add(requestPath(test.path, module.path))
  if (values.some((name) => !name || (!isBuiltin(name) && !permittedImports.has(name))))
    reject('COMPANION_SCOPE', '所选测试还直接依赖未授权的文件或外部包。请核对只读范围或改选独立单测。')
  return matches[0]
}

// Repeat the same checks when the plan is approved and just before spawning
// the isolated runner. The returned bytes are copied, never opened in place.
export async function selectedTest(task: JobRecord, options: Options | undefined, execute: boolean) {
  const s = task.orchestration,
    p = s.planning,
    test = p.companionTest
  if (
    !test ||
    !options ||
    !permitted(s, test.path) ||
    (execute && (!hasTestApproval(s) || s.project.companions?.[test.path] !== test.hash))
  )
    reject('COMPANION_APPROVAL', '配套测试缺少当前计划的桌面授权。')
  if (p.reviewRoot !== (await workspaceIdentity(task.workspacePath)))
    reject('WORKSPACE_CHANGED', '项目目录已变化，请重新选择配套测试。', 409)
  const body = await readTest(task.workspacePath, test.path, options).catch(() => undefined)
  if (body === undefined || testDigest(body) !== test.hash)
    reject('WORKSPACE_CHANGED', '原始测试文件已变化或无法核验，已停止执行。', 409)
  const subject = await inspect(task, test, body).catch((error) => {
    if (error?.code === 'COMPANION_SCOPE') throw error
    reject('COMPANION_SCOPE', '无法核验所选测试的静态导入，请检查文件语法。')
  })
  const localModules = test.modules ? await companionModules(task, test, body, options, false) : undefined
  if (p.reviewRoot !== (await workspaceIdentity(task.workspacePath)))
    reject('WORKSPACE_CHANGED', '项目目录已变化。', 409)
  return { ...test, body, subject, localModules }
}
