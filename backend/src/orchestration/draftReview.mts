import { createHash } from 'node:crypto'
import type { JobRecord } from '../contracts.mjs'
import { messageEdit } from './authoringHints.mts'
import { contradictoryBounds, contradictoryFixture, method, type ReviewNode } from './draftAssertions.mts'
import { excludesOutput } from './draftBounds.mts'
import { unusedMessageDefault } from './draftMessages.mts'
import { browserCompiler } from './formatChecks.mts'
import type { TargetCheck } from './targetedChecks.mts'

const runner = /^(vitest|@jest\/globals|jest|mocha|ava|bun:test|@playwright\/test)(?:\/|$)/

// The pinned compiler checks only the approved snapshot. Keep missing
// transitive declarations partial. Never return raw compiler lines.
export function unsupportedRunner(task: JobRecord, files: string[], lines: string[]) {
  const { planning, project, recon } = task.orchestration
  if (
    !planning.draftUnit ||
    planning.runCompanion ||
    files.length !== 1 ||
    project.baseline?.[files[0]] !== null
  )
    return
  if (!recon?.detectedRunners.includes('node_test')) return
  const command = task.command?.toLowerCase() ?? ''
  for (const line of lines) {
    const location = /^(.+?)\((\d+),(\d+)\): error TS2307: Cannot find module '([^']+)'/.exec(line)
    if (!location || location[1].replaceAll('\\', '/') !== files[0]) continue
    const name = runner.exec(location[4])?.[1]
    if (!name) continue
    const label = name.replace(/^@/, '').split(/[/:]/)[0]
    if (command.includes(label) || (name === 'vitest' && recon.detectedRunners.includes('vitest'))) continue
    return (
      'TS2307 (' +
      location[2] +
      ',' +
      location[3] +
      ') 新单测引入了快照中未确认的测试框架。改用 node:test 和 node:assert/strict，不要安装依赖。'
    )
  }
}

type Parser = {
  babelParse: (text: string, opts: object) => { program: { body: ReviewNode[] } }
  walk: (tree: unknown, visitor: { enter(node: ReviewNode, parent?: ReviewNode): void }) => void
}

function firstStatement(branch?: ReviewNode) {
  return branch?.type === 'BlockStatement' && Array.isArray(branch.body) ? branch.body[0] : branch
}

function returnsError(node: ReviewNode) {
  const guard = node.test
  if (
    node.type !== 'IfStatement' ||
    guard?.operator !== 'instanceof' ||
    guard.right?.name !== 'Error' ||
    !guard.left?.name
  )
    return false
  const direct = firstStatement(node.consequent)
  if (direct?.type !== 'ReturnStatement') return false
  const value = direct.argument
  return (value?.type === 'TSAsExpression' ? value.expression : value)?.name === guard.left.name
}

// Only inspect a direct copy in the same branch as the untrusted object.
// Skip nested scopes, try/catch, filtered sources and intermediate values.
function eagerErrorCopy(fn: ReviewNode) {
  if (fn.type !== 'FunctionDeclaration' || !fn.body || Array.isArray(fn.body) || !Array.isArray(fn.body.body))
    return
  const [identity, node] = fn.body.body
  if (!identity || !returnsError(identity) || node?.type !== 'IfStatement') return
  const guard = node.test
  const type = guard?.operator === '&&' ? guard.right : guard
  if (type?.operator !== '===' || type.left?.operator !== 'typeof' || type.right?.value !== 'object') return
  const source = type.left.argument?.name
  if (
    !source ||
    source !== identity.test?.left?.name ||
    !fn.params?.some((p) => p.type === 'Identifier' && p.name === source) ||
    (guard !== type && guard?.left?.name !== source)
  )
    return
  const first = firstStatement(node.consequent)
  let value = first?.type === 'ReturnStatement' ? first.argument : first?.declarations?.[0]?.init
  if (value?.type === 'TSAsExpression') value = value.expression
  if (method(value?.callee, 'assign')?.name !== 'Object') return
  const [target, other] = value?.arguments ?? []
  if (target?.type === 'NewExpression' && target.callee?.name === 'Error' && other?.name === source)
    return value?.loc?.start.line
}

function thrownCode(node: ReviewNode) {
  if (node.type !== 'ThrowStatement' || method(node.argument?.callee, 'assign')?.name !== 'Object') return
  const [error, fields] = node.argument?.arguments ?? []
  if (error?.callee?.name !== 'Error' || fields?.type !== 'ObjectExpression') return
  const prop = fields.properties?.find((p) => !p.computed && p.key?.name === 'code')
  const code = prop?.value as ReviewNode | undefined
  if (code?.type === 'StringLiteral' && typeof code.value === 'string') return code.value
}

// Keep predicates inside the comparison. Report only coordinates and a fixed
// suggestion, never the guard, message, helper name, or original path.
function threshold(node?: ReviewNode) {
  if (node?.operator === '>' && node.right?.type === 'Identifier') return node.right.name
}
class GuardMessages {
  mixed = new Map<string, { conditions: Set<string>; line: number }>()
  split = new Set<string>()
  recordLimit(node: ReviewNode, body: string, helper?: string) {
    const guard = node.test
    const name = threshold(guard)
    if (name && firstStatement(node.consequent)?.type === 'ThrowStatement') this.split.add(name)
    if (!helper || guard?.operator !== '||' || !node.loc) return
    const group = [guard]
    while (group.length) {
      const next = group.pop()
      if (next?.operator === '||' && next.left && next.right) {
        group.push(next.left, next.right)
        continue
      }
      const key = threshold(next)
      if (!key) continue
      const record = this.mixed.get(key) ?? { conditions: new Set<string>(), line: node.loc.start.line }
      record.conditions.add(JSON.stringify([helper, body.slice(guard.start, guard.end)]))
      this.mixed.set(key, record)
    }
  }

  incomplete(previous: GuardMessages) {
    for (const [key, row] of this.mixed) {
      const old = previous.mixed.get(key)
      if (!old || !this.split.has(key) || previous.split.has(key) || old.conditions.size < 2) continue
      if (
        old.conditions.size > row.conditions.size &&
        [...row.conditions].some((item) => old.conditions.has(item))
      )
        return row.line
    }
  }
  calls = new Map<string, number>()
  shared = new Map<string, string>()
  fixed = new Map<string, number>()

  record(node: ReviewNode, body: string) {
    const direct = firstStatement(node.consequent)
    const call = direct?.expression
    const helper = call?.type === 'CallExpression' && !call.arguments?.length && call.callee?.name
    this.recordLimit(node, body, helper || undefined)
    if (helper) this.calls.set(helper, (this.calls.get(helper) ?? 0) + 1)
    const guard = node.test
    if (guard?.operator !== '||' || guard.start === undefined || guard.end === undefined) return
    const key = body.slice(guard.start, guard.end)
    if (helper) this.shared.set(key, helper)
    if (direct?.type !== 'ThrowStatement' || !direct.loc) return
    let error = direct.argument
    if (method(error?.callee, 'assign')?.name === 'Object') error = error?.arguments?.[0]
    if (error?.callee?.name === 'Error' && error.arguments?.[0]?.type === 'StringLiteral')
      this.fixed.set(key, direct.loc.start.line)
  }

  changedFrom(previous: GuardMessages) {
    for (const [key, line] of this.fixed) {
      const helper = previous.shared.get(key)
      if (helper && (previous.calls.get(helper) ?? 0) > 1 && this.calls.has(helper)) return line
    }
  }
}

function clippedText(node: ReviewNode) {
  if (node.type !== 'ConditionalExpression') return
  const guard = node.test
  const name = method(guard?.left, 'length')?.name
  if (!name || guard?.operator !== '>' || guard.right?.type !== 'NumericLiteral') return
  const limit = guard.right.value
  const branch = node.consequent
  const parts =
    branch?.type === 'TemplateLiteral'
      ? branch.expressions
      : branch?.operator === '+' && branch.right?.type === 'StringLiteral'
        ? [branch.left]
        : []
  for (const expr of parts ?? []) {
    if (
      expr?.type === 'CallExpression' &&
      (method(expr.callee, 'slice')?.name === name || method(expr.callee, 'substring')?.name === name) &&
      expr.arguments?.length === 2 &&
      expr.arguments[0].value === 0 &&
      expr.arguments[1].value === limit
    )
      return `${name}:${String(limit)}`
  }
}

// Inspect syntax only. Never run a draft or resolve application plugins.
function facts(parser: Parser, file: string, body: string) {
  const plugins = ['typescript']
  if (/x$/i.test(file)) plugins.push('jsx')
  const ast = parser.babelParse(body, { sourceType: 'unambiguous', plugins })
  const patterns = new Set<string>()
  const literalProps = new Map<string, number[]>()
  const excerpts = new Map<string, number>()
  const guards = new GuardMessages()
  const codes = new Map<string, number>()
  let eagerCopy: number | undefined
  let identityGuards = 0
  let ambiguous = false
  let cast: number | undefined
  parser.walk(ast, {
    enter(node, parent) {
      if (node.type === 'RegExpLiteral') patterns.add(JSON.stringify([node.pattern, node.flags]))
      if (node.type === 'JSXAttribute' && node.loc) {
        const value = node.value as ReviewNode | undefined
        if (
          value?.type === 'StringLiteral' &&
          typeof value.value === 'string' &&
          /\$\{[^{}]+\}/.test(value.value)
        ) {
          const key = body.slice(node.start, node.end)
          const lines = literalProps.get(key) ?? []
          lines.push(node.loc.start.line)
          literalProps.set(key, lines)
        }
      }
      if (node.type === 'IfStatement') guards.record(node, body)
      const code = thrownCode(node)
      if (code && node.loc) codes.set(code, node.loc.start.line)
      eagerCopy ??= eagerErrorCopy(node)
      if (returnsError(node)) identityGuards++
      const excerpt = clippedText(node)
      if (excerpt && node.loc) excerpts.set(excerpt, node.loc.start.line)
      if (
        node.type === 'Identifier' &&
        (node.name === 'JSON' || node.name === 'Buffer' || node.name === 'assert') &&
        !(parent?.type === 'MemberExpression' && parent.object === node) &&
        !(node.name === 'assert' && parent?.type === 'ImportDefaultSpecifier')
      )
        ambiguous = true
      if (node.type !== 'TSAsExpression' && node.type !== 'TSTypeAssertion') return
      const callee = node.expression?.callee
      if (callee?.object?.name === 'JSON' && callee.property?.name === 'parse') cast ??= node.loc?.start.line
    },
  })
  return {
    patterns,
    literalProps,
    cast,
    identityGuards,
    excerpts,
    guards,
    codes,
    eagerCopy,
    statements: ambiguous ? [] : ast.program.body,
  }
}

function jsxWarning(line: number) {
  return `第 ${line} 行的 JSX 属性会原样显示模板占位符。若要插入变量，请改用花括号表达式。`
}

type Facts = ReturnType<typeof facts>
function checkBounds(parser: Parser, task: JobRecord, file: string, after: Facts) {
  const impossible = contradictoryFixture(after.statements)
  if (impossible?.kind === 'range')
    return {
      failed: true,
      detail: `第 ${impossible.line} 行的字符范围断言与输入常量矛盾。请核对匹配标志、字符范围与预期布尔值。测试草稿未执行。`,
    }
  if (impossible)
    return {
      failed: true,
      detail: `第 ${impossible.line} 行的断言与静态构造的 UTF-8 字节数矛盾。请按原有阈值调整样例。测试草稿未执行。`,
    }
  const conflict = contradictoryBounds(after.statements)
  if (!conflict) return
  const where = `第 ${conflict.start} 行与第 ${conflict.end} 行`
  if (!conflict.repeated)
    return {
      failed: true,
      detail: `${where}对同一常量的区间断言矛盾。请分开验证输入和返回值。测试草稿未执行。`,
    }
  const project = task.orchestration.project
  if (
    conflict.callee &&
    excludesOutput(
      project,
      file,
      after.statements,
      conflict.callee,
      conflict.minimum,
      (source) => facts(parser, file, source).statements
    )
  )
    return {
      failed: true,
      detail: `${where}的返回值断言与只读实现的全部正常出口矛盾。只对原始输入断言超限，单独核对降级输出是否省略字段。测试草稿未执行。`,
    }
  return {
    failed: false,
    detail: `${where}对重复调用的输出给出相反约束。请确认调用是否有状态，区分输入和输出。测试草稿未执行。`,
  }
}

function changedContract(task: JobRecord, before: Facts, after: Facts) {
  if (
    after.eagerCopy &&
    before.identityGuards &&
    after.identityGuards &&
    task.orchestration.planning.acceptance?.some(
      (a) => /message|getter/i.test(a) && /读取失败|访问失败|抛错|抛异常|throws?/i.test(a)
    )
  )
    return `第 ${after.eagerCopy} 行直接复制未知对象，会在兜底前触发可枚举 getter。请在受保护的分支单次读取消息，保留原有 Error 身份和元数据。`
  const command = task.command ?? ''
  if (
    before.codes.size &&
    messageEdit(command) &&
    /仅(?:在|改|调整|修改)|只(?:在|改|调整|修改)|\bonly\b/i.test(command) &&
    !/错误码|状态码|error code|status code/i.test(command)
  ) {
    for (const [code, line] of after.codes)
      if (!before.codes.has(code))
        return `第 ${line} 行新增错误码。仅修改提示时请保留原错误码，核对各入口是否都区分了对应的失败原因。`
  }
}

function reviewNewTest(task: JobRecord, file: string) {
  const { planning, project } = task.orchestration
  return (
    project.baseline?.[file] === null && (planning.draftUnit || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(file))
  )
}

export async function draftReview(
  task: JobRecord,
  file: string,
  body: string
): Promise<TargetCheck | undefined> {
  const { project } = task.orchestration
  if (!/\.[cm]?[jt]sx?$/i.test(file)) return
  const draft = reviewNewTest(task, file)
  const original = project.source?.[file]
  const message = typeof original === 'string' && messageEdit(task.command ?? '')
  const identity = typeof original === 'string' && /instanceof\s+Error\b/.test(original)
  const jsx = /\.[jt]sx$/i.test(file) && body.includes('${')
  if (!draft && !message && !identity && !jsx) return
  const warning = (detail: string): TargetCheck => ({
    kind: 'text',
    file,
    status: 'partial',
    passed: false,
    partial: true,
    detail,
  })
  const fail = (detail: string): TargetCheck => ({
    kind: 'text',
    file,
    status: 'failed',
    passed: false,
    detail,
  })
  try {
    const parser = (await browserCompiler()) as Parser
    const after = facts(parser, file, body)
    const issue = draft && checkBounds(parser, task, file, after)
    if (issue) return issue.failed ? fail(issue.detail) : warning(issue.detail)
    if (jsx && project.baseline?.[file] === null && after.literalProps.size)
      return warning(jsxWarning([...after.literalProps.values()][0][0]))
    if (draft && after.cast)
      return warning(
        '第 ' +
          after.cast +
          ' 行对 JSON.parse 结果作了类型断言，不能证明字段存在。请核对不同返回分支中可能省略的字段及对应断言。测试草稿未执行。'
      )
    if (
      typeof original !== 'string' ||
      createHash('sha256').update(original).digest('hex') !== project.baseline?.[file]
    )
      return
    const before = facts(parser, file, original)
    const changed = changedContract(task, before, after)
    if (changed) return fail(changed)
    for (const [key, lines] of after.literalProps) {
      const added = lines[before.literalProps.get(key)?.length ?? 0]
      if (added) return warning(jsxWarning(added))
    }
    if (identity && after.identityGuards < before.identityGuards)
      return warning(
        '原有 Error 分支不再直接返回原对象。请核对冻结对象和只读属性是否会抛错，并验证空消息、对象标识、错误码和状态。'
      )
    if (!message) return
    const unchanged = unusedMessageDefault(parser.walk, before.statements, after.statements, original, body)
    if (unchanged && /区分|不同|differentiate|distinguish/i.test(task.command))
      return fail(
        `第 ${unchanged} 行只添加了默认参数，所有调用仍使用原提示。请按不同失败原因更新实际调用，保留原判断条件。`
      )
    const partial = after.guards.incomplete(before.guards)
    if (
      partial &&
      /区分|differentiate|distinguish/i.test(task.command) &&
      !/(?:只|仅)(?:修改|调整|在)?(?:读|写)/.test(task.command)
    )
      return warning(
        `第 ${partial} 行仍把同名上限与其他拒绝原因合并。请核对是否属于同一限制，保留原有校验、错误码和其他异常的语义。`
      )
    const grouped = after.guards.changedFrom(before.guards)
    if (grouped)
      return warning(
        `第 ${grouped} 行为多种原因共用一条新错误提示。请逐项核对条件与文案是否相符，以及其他分支是否仍使用原提示。`
      )
    if ([...before.patterns].some((pattern) => !after.patterns.has(pattern)))
      return warning(
        '原有正则表达式发生变化，可能改变可接受的输入。若只调整提示文案，请保留原校验规则，复核有效输入和错误分支。'
      )
    for (const [key, line] of after.excerpts) {
      if (!before.excerpts.has(key))
        return warning(`第 ${line} 行的文本摘要可能切断代理对。请按 Unicode 码点截取，并核对边界字符。`)
    }
  } catch {
    return warning('无法完成草稿结构复核，请人工核对变更范围。')
  }
}
