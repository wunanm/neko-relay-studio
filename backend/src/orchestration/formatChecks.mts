import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { JobRecord } from '../contracts.mjs'
import type { TargetCheck } from './targetedChecks.mts'

// Use shipped parsers only. Never resolve compiler plugins, preprocessors,
// external scripts, configs or custom YAML constructors from the project.
const repo = path.resolve(import.meta.dirname, '../../..')
const root = path.basename(repo) === '.dist-node' ? path.dirname(repo) : repo
const load = createRequire(import.meta.url)
type EventNode = {
  value?: unknown
  items?: EventNode[]
  get?: (key: string, keepScalar: true) => EventNode | undefined
}
type Pair = { key?: { value?: unknown }; value?: EventNode }
type Document = {
  errors: { linePos?: { line: number; col: number }[] }[]
  warnings: unknown[]
  get: (key: string, keepScalar: true) => EventNode | undefined
}

// Inspect only literal event names in the top-level trigger. Values, aliases,
// expressions and command bodies are never evaluated or copied into a receipt.
function workflowEvents(doc: Document) {
  const on = doc.get('on', true)
  const names = on?.items?.map((e) => (e as Pair).key?.value ?? e.value) ?? [on?.value]
  return ['push', 'pull_request', 'pull_request_target', 'schedule', 'workflow_run', 'release'].filter(
    (name) => names.includes(name)
  )
}
// Compare only simple, literal version floors in already approved manifests.
// A separate job may target a different package, so this remains advisory.
function nodeMajor(step: EventNode) {
  const version = step.get?.('with', true)?.get?.('node-version', true)?.value
  if (typeof version !== 'string' && typeof version !== 'number') return
  return /^(\d{1,3})(?:\.(?:x|\d{1,3})){0,2}$/i.exec(String(version))?.[1]
}
function* workflowSteps(docs: Document[]) {
  for (const doc of docs) {
    const jobs = doc.get('jobs', true)
    for (const job of jobs?.items ?? []) {
      yield (job as Pair).value?.get?.('steps', true)?.items ?? []
    }
  }
}
// An input read proves nothing about workspace existence. Only inspect a
// literal after a default checkout and narrowly understood diagnostics.
function versionInput(steps: EventNode[]) {
  let checkout = false
  for (const step of steps) {
    const action = step.get?.('uses', true)?.value
    const options = step.get?.('with', true)
    const command = step.get?.('run', true)?.value
    if (step.get?.('if', true) || step.get?.('shell', true) || step.get?.('env', true)) return
    if (typeof command === 'string' && !action) {
      if (
        !command
          .trim()
          .split(/\r?\n/)
          .every((line) =>
            /^(?:(?:node|npm)\s+(?:--version|-v)|echo\s+"(?:node|npm):\s*\$\((?:node|npm)\s+(?:--version|-v)\)")$/i.test(
              line.trim()
            )
          )
      )
        return
      continue
    }
    if (typeof action !== 'string' || command !== undefined) return
    if (!checkout && !options && /^actions\/checkout@v\d+$/i.test(action)) {
      checkout = true
      continue
    }
    if (!checkout || !/^actions\/setup-node@v\d+$/i.test(action) || options?.get?.('node-version', true))
      return
    const literal = options?.get?.('node-version-file', true)?.value
    if (typeof literal !== 'string' || literal.length > 256) return
    const relative = literal.replace(/^\.\//, '')
    if (relative.split('/').every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..'))
      return relative
    return
  }
}

// Do not resolve the proposed string as a path, probe any files, or claim
// that an unconfirmed input is absent. Only hash pre-approved source entries.
function unverifiedVersionInput(task: JobRecord | undefined, file: string, docs: Document[]) {
  if (!task || docs.length !== 1) return false
  const { planning, approvals, planVersion, planHash, project } = task.orchestration
  if (
    !planning?.native ||
    !planning.conversationExecution ||
    !planning.files?.includes(file) ||
    !project.files?.includes(file) ||
    project.baseline?.[file] !== null ||
    !planHash ||
    !/^[\da-f]{64}$/.test(planHash) ||
    !Number.isSafeInteger(planVersion) ||
    planVersion < 1 ||
    approvals?.findLast((a) => a.gate === 'plan' && a.planVersion === planVersion && a.planHash === planHash)
      ?.status !== 'approved'
  )
    return false
  for (const steps of workflowSteps(docs)) {
    const name = versionInput(steps)
    if (
      !name ||
      task.command?.includes(name) ||
      /node-version-file|版本文件/i.test(task.command ?? '') ||
      project.files.includes(name)
    )
      continue
    const approved = project.references?.find((ref) => ref === name && planning.references?.includes(ref))
    if (!approved) return true
    const source = project.source?.[approved]
    if (
      typeof source !== 'string' ||
      createHash('sha256').update(source).digest('hex') !== project.baseline?.[approved]
    )
      return true
  }
  return false
}
function runtimeAdvice(docs: Document[], minimum?: string) {
  let note: string | undefined
  for (const steps of workflowSteps(docs)) {
    let printedVersion = false
    for (const step of steps) {
      const command = step.get?.('run', true)?.value
      if (typeof command === 'string' && /^\s*node\s+(?:--version|-v)\s*$/m.test(command))
        printedVersion = true
      const action = step.get?.('uses', true)?.value
      if (typeof action !== 'string' || !/^actions\/setup-node@/i.test(action)) continue
      const order = printedVersion ? '前置诊断显示运行器当前版本，不能证明后续配置的版本。' : ''
      printedVersion = false
      const major = nodeMajor(step)
      if (!major) continue
      if (!minimum)
        return `${order}工作流指定 Node ${major}，尚未核实项目版本要求。请核对各子项目的运行环境与依赖安装步骤。`
      if (Number(major) < Number(minimum.split('.')[0]))
        return `${order}工作流指定 Node ${major}，低于已核对模块的最低版本 ${minimum}。请核对任务对应的子项目与依赖安装步骤。`
      if (order) note = order
    }
  }
  return note
}
type Block = { lang?: string; src?: string; content: string }
type Descriptor = { template: Block | null; script: Block | null; scriptSetup: Block | null }
// The browser build has no Node loader or project plugin API.
type Vue = {
  parse: (source: string, options: object) => { descriptor: Descriptor; errors: unknown[] }
  compileTemplate: (options: object) => { errors: unknown[] }
  compileScript: (descriptor: Descriptor, options: object) => unknown
}
function checkYaml(
  body: string,
  error: (detail: string, status?: 'failed' | 'unavailable') => TargetCheck,
  ok: TargetCheck,
  advice?: TargetCheck[],
  minimum?: string,
  task?: JobRecord
) {
  let parser: { parseAllDocuments: (input: string, options: object) => Document[] }
  try {
    // This exact self-contained bundle is pinned in desktop/package-lock.json.
    parser = load(path.join(root, 'desktop/node_modules/playwright-core/lib/utilsBundleImpl/index.js')).yaml
    if (!parser?.parseAllDocuments) throw Error()
  } catch {
    return error('YAML 解析器不可用', 'unavailable')
  }
  try {
    const docs = parser.parseAllDocuments(body, {
      schema: 'core',
      strict: true,
      uniqueKeys: true,
      resolveKnownTags: false,
    })
    // Inspect syntax only. Never expand aliases or materialize YAML as JS values.
    for (const doc of docs) {
      const pos = doc.errors[0]?.linePos?.[0]
      if (doc.errors.length) return error(pos ? `YAML 语法错误 (${pos.line},${pos.col})` : 'YAML 语法错误')
      if (doc.warnings.length) return error('YAML 含未识别的标签或指令')
    }
    if (advice && /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(ok.file)) {
      if (unverifiedVersionInput(task, ok.file, docs))
        advice.push({
          file: ok.file,
          kind: 'text',
          passed: false,
          status: 'failed',
          detail:
            'node-version-file 没有已授权快照依据。去掉对该文件的依赖，按需求直接使用运行器环境。不要猜测版本、安装步骤或项目脚本。',
        })
      const events = [...new Set(docs.flatMap(workflowEvents))]
      const runtime = runtimeAdvice(docs, minimum)
      if (events.length || runtime)
        advice.push({
          file: ok.file,
          kind: 'text',
          status: 'partial',
          partial: true,
          passed: false,
          detail: [
            events.length
              ? `新工作流包含自动触发事件 ${events.join('、')}。请核对触发范围和执行步骤，当前未运行 CI。`
              : '',
            runtime,
          ]
            .filter(Boolean)
            .join(''),
        })
    }
    return ok
  } catch {
    return error('YAML 解析失败')
  }
}
export async function browserCompiler(): Promise<unknown> {
  const url = pathToFileURL(
    path.join(root, 'backend/node_modules/@vue/compiler-sfc/dist/compiler-sfc.esm-browser.js')
  )
  return import(url.href)
}
export async function formatCheck(
  file: string,
  body: string,
  newFileAdvice?: TargetCheck[],
  minimum?: string,
  task?: JobRecord
): Promise<TargetCheck> {
  const kind = /\.vue$/i.test(file) ? 'vue' : 'yaml'
  const error = (detail: string, status: 'failed' | 'unavailable' = 'failed'): TargetCheck => ({
    kind,
    file,
    passed: false,
    status,
    detail,
  })
  const ok: TargetCheck = { file, kind, passed: true, status: 'passed' }
  if (kind === 'yaml') return checkYaml(body, error, ok, newFileAdvice, minimum, task)
  let compiler: Vue
  try {
    compiler = (await browserCompiler()) as Vue
    if (!compiler.parse || !compiler.compileTemplate || !compiler.compileScript) throw Error()
  } catch {
    return error('Vue 编译器不可用', 'unavailable')
  }
  try {
    const { descriptor, errors } = compiler.parse(body, { filename: file, sourceMap: false })
    if (errors.length) return error('Vue 单文件组件结构错误')
    const { template, script, scriptSetup } = descriptor
    if (template?.src || script?.src || scriptSetup?.src || (template?.lang && template.lang !== 'html'))
      return error('外部资源或模板预处理器未获授权', 'unavailable')
    const lang = scriptSetup?.lang ?? script?.lang ?? 'js'
    if (!['js', 'jsx', 'ts', 'tsx'].includes(lang)) return error('暂不支持此脚本语言', 'unavailable')
    if (template) {
      const result = compiler.compileTemplate({
        id: 'check',
        filename: file,
        source: template.content,
        transformAssetUrls: false,
        compilerOptions: { expressionPlugins: lang.startsWith('ts') ? ['typescript'] : [] },
      })
      if (result.errors.length) return error('Vue 模板编译失败')
    }
    if (script || scriptSetup) {
      // Check syntax first, even when a type-only import will need files
      // outside this candidate. Do not expose the project to compileScript.
      const { transform } = await import('esbuild')
      for (const block of [script, scriptSetup])
        if (block)
          await transform(block.content, { loader: lang as 'js' | 'jsx' | 'ts' | 'tsx', logLevel: 'silent' })
      try {
        compiler.compileScript(descriptor, { id: 'check', sourceMap: false })
      } catch (cause) {
        // Match only the pinned browser compiler's diagnostic, never a path
        // or source excerpt echoed further down an unrelated error message.
        if (
          cause instanceof Error &&
          cause.message.startsWith(
            '[@vue/compiler-sfc] No fs option provided to `compileScript` in non-Node environment. File system access is required for resolving imported types.'
          )
        )
          return error('Vue 组件依赖外部类型声明，当前检查未获授权读取', 'unavailable')
        throw cause
      }
    }
    return ok
  } catch {
    return error('Vue 模板或脚本编译失败')
  }
}
