// Narrow view of the browser compiler's Babel AST. No loader, project code,
// runtime expression evaluation or module resolution is used here.
export type ReviewNode = {
  type: string
  name?: string
  start?: number
  end?: number
  loc?: { start: { line: number } }
  value?: unknown
  object?: ReviewNode
  property?: ReviewNode
  computed?: boolean
  key?: ReviewNode
  callee?: ReviewNode
  arguments?: ReviewNode[]
  operator?: string
  left?: ReviewNode
  right?: ReviewNode
  expression?: ReviewNode
  kind?: string
  declarations?: ReviewNode[]
  declaration?: ReviewNode
  properties?: ReviewNode[]
  id?: ReviewNode
  init?: ReviewNode
  params?: ReviewNode[]
  body?: ReviewNode[] | ReviewNode
  source?: ReviewNode
  importKind?: string
  specifiers?: ReviewNode[]
  local?: ReviewNode
  imported?: ReviewNode
  pattern?: string
  flags?: string
  consequent?: ReviewNode
  alternate?: ReviewNode
  test?: ReviewNode
  argument?: ReviewNode
  expressions?: ReviewNode[]
}

export function method(node: ReviewNode | undefined, name: string) {
  return node?.type === 'MemberExpression' && !node.computed && node.property?.name === name
    ? node.object
    : undefined
}

export function natural(node?: ReviewNode): number | undefined {
  if (node?.type === 'NumericLiteral' && Number.isSafeInteger(node.value)) return node.value as number
  if (node?.type !== 'BinaryExpression' || node.operator !== '*') return
  const a = node.left?.value
  const b = node.right?.value
  if (
    node.left?.type === 'NumericLiteral' &&
    node.right?.type === 'NumericLiteral' &&
    typeof a === 'number' &&
    typeof b === 'number' &&
    Number.isSafeInteger(a * b)
  )
    return a * b
}

// Represent strings by byte counts. Never expand repetitions, even for huge
// or deeply nested inputs. Strings with unmatched surrogates do not compose.
type Size = { bytes: number; quoted?: number; unit?: string }
const literal = (s: string): Size => ({
  unit: s,
  bytes: Buffer.byteLength(s),
  quoted: Buffer.byteLength(JSON.stringify(s)),
})

function fixtureSize(node: ReviewNode | undefined, values: Map<string, Size>): Size | undefined {
  if (node?.type === 'Identifier' && node.name) return values.get(node.name)
  if (node?.type === 'StringLiteral' && typeof node.value === 'string') return literal(node.value)
  if (node?.type !== 'CallExpression' || node.arguments?.length !== 1) return
  const arg = node.arguments[0]
  const base = method(node.callee, 'repeat')
  if (base?.type === 'StringLiteral' && typeof base.value === 'string' && base.value.isWellFormed()) {
    const count = natural(arg)
    if (count === undefined || count > 1_000_000) return
    const { bytes, quoted } = literal(base.value)
    if (quoted !== undefined && bytes * count <= 16 * 1024 * 1024)
      return { bytes: bytes * count, quoted: (quoted - 2) * count + 2, unit: count ? base.value : '' }
  }
  if (method(node.callee, 'stringify')?.name !== 'JSON') return
  const bytes = jsonSize(arg, values, 0)
  if (bytes !== undefined) return { bytes }
}

function jsonSize(node: ReviewNode, values: Map<string, Size>, depth: number): number | undefined {
  if (depth > 12) return
  if (node.type === 'BooleanLiteral' || node.type === 'NumericLiteral')
    return Buffer.byteLength(JSON.stringify(node.value))
  if (node.type === 'NullLiteral') return 4
  if (node.type !== 'ObjectExpression') {
    if (method(node.callee, 'stringify')) return
    return fixtureSize(node, values)?.quoted
  }
  const keys = new Set<string>()
  let size = 2
  for (const entry of node.properties ?? []) {
    if (entry.type !== 'ObjectProperty' || entry.computed || !entry.value) return
    const key = entry.key?.type === 'Identifier' ? entry.key.name : entry.key?.value
    if (typeof key !== 'string' || key === '__proto__' || keys.has(key)) return
    const n = jsonSize(entry.value as ReviewNode, values, depth + 1)
    if (n === undefined) return
    size += (keys.size ? 1 : 0) + Buffer.byteLength(JSON.stringify(key)) + 1 + n
    keys.add(key)
  }
  return size
}

// Match a single explicit range against the unexpanded repeat unit. No
// regular expression from the draft is compiled or run, even for huge inputs.
function rangeContradiction(call: ReviewNode | undefined, values: Map<string, Size>) {
  if (call?.type !== 'CallExpression' || !call.arguments) return
  const args = call.arguments
  if (args.length !== 2 && !(args.length === 3 && args[2].type === 'StringLiteral')) return
  const [probe, expected] = args
  const equal = method(call.callee, 'equal') ?? method(call.callee, 'strictEqual')
  if (equal?.name !== 'assert' || expected.type !== 'BooleanLiteral') return
  const regex = method(probe.callee, 'test')
  if (
    probe.type !== 'CallExpression' ||
    probe.arguments?.length !== 1 ||
    regex?.type !== 'RegExpLiteral' ||
    !regex.pattern ||
    (regex.flags && regex.flags !== 'u')
  )
    return
  const range = /^\[(\\u[\da-fA-F]{4}|[a-zA-Z0-9])-(\\u[\da-fA-F]{4}|[a-zA-Z0-9])\]$/.exec(regex.pattern)
  const unit = fixtureSize(probe.arguments[0], values)?.unit
  if (!range || unit === undefined || unit.length > 8192) return
  const decode = (v: string) => (v.length === 1 ? v.charCodeAt(0) : Number.parseInt(v.slice(2), 16))
  const lo = decode(range[1])
  const hi = decode(range[2])
  if (lo > hi) return
  let found = false
  for (let i = 0; i < unit.length; i++) {
    const code = regex.flags === 'u' ? unit.codePointAt(i) : unit.charCodeAt(i)
    if (code === undefined) return
    if (code >= lo && code <= hi) {
      found = true
      break
    }
    if (code > 0xffff) i++
  }
  return found !== expected.value
}

function contradictory(node: ReviewNode | undefined, values: Map<string, Size>) {
  if (
    node?.type !== 'CallExpression' ||
    method(node.callee, 'ok')?.name !== 'assert' ||
    !node.arguments ||
    (node.arguments.length !== 1 &&
      !(node.arguments.length === 2 && node.arguments[1].type === 'StringLiteral'))
  )
    return
  const expr = node.arguments[0]
  if (expr.type !== 'BinaryExpression') return
  const { left, right, operator } = expr
  if (
    left?.type !== 'CallExpression' ||
    method(left.callee, 'byteLength')?.name !== 'Buffer' ||
    left.arguments?.length !== 1
  )
    return
  const size = fixtureSize(left.arguments[0], values)
  const threshold = natural(right)
  if (size === undefined || threshold === undefined) return
  if (operator === '>=') return size.bytes < threshold
  if (operator === '>') return size.bytes <= threshold
  if (operator === '<') return size.bytes >= threshold
  if (operator === '<=') return size.bytes > threshold
}

function fixtureAssertion(fn: ReviewNode) {
  if (
    fn.type !== 'ArrowFunctionExpression' ||
    fn.params?.length !== 0 ||
    !fn.body ||
    Array.isArray(fn.body) ||
    !Array.isArray(fn.body.body)
  )
    return
  const values = new Map<string, Size>()
  for (const line of fn.body.body) {
    if (line.type === 'ExpressionStatement') {
      const bytes = contradictory(line.expression, values)
      if (bytes && line.loc) return { line: line.loc.start.line, kind: 'bytes' }
      const range = rangeContradiction(line.expression, values)
      if (range && line.loc) return { line: line.loc.start.line, kind: 'range' }
      if (bytes === false || range === false) continue
      return
    }
    if (line.type !== 'VariableDeclaration' || line.kind !== 'const' || line.declarations?.length !== 1)
      return
    const decl = line.declarations[0]
    const name = decl.id?.name
    if (!name || ['assert', 'test', 'Buffer', 'JSON'].includes(name)) return
    const size = fixtureSize(decl.init, values)
    if (!size) return
    values.set(name, size)
  }
}

// Inspect the straight-line setup of a single ordinary Node test. A branch,
// computed value, shadowed builtin or another top-level effect ends proof.
export function contradictoryFixture(statements: ReviewNode[]) {
  const bindings = new Set<string>()
  for (const statement of statements) {
    if (statement.type === 'ImportDeclaration') {
      if (statement.importKind !== 'type') bindNodeImports(statement, bindings)
      continue
    }
    if (pureRegexDeclaration(statement)) continue
    if (!bindings.has('test') || !bindings.has('assert') || statement.type !== 'ExpressionStatement') return
    // Code after registration can still change the environment of the callback.
    if (statement !== statements.at(-1)) return
    const call = statement.expression
    if (call?.type !== 'CallExpression' || call.callee?.name !== 'test') return
    if (call.arguments?.length === 2 && call.arguments[0].type === 'StringLiteral')
      return fixtureAssertion(call.arguments[1])
    return
  }
}

function bindNodeImports(statement: ReviewNode, bindings: Set<string>) {
  for (const spec of statement.specifiers ?? []) {
    if (spec.importKind === 'type') continue
    const name = spec.local?.name
    const source = statement.source?.value
    const direct = spec.type === 'ImportDefaultSpecifier'
    if (name === 'assert' && direct && source === 'node:assert/strict') bindings.add(name)
    if (name === 'test' && (direct || spec.imported?.name === 'test') && source === 'node:test')
      bindings.add(name)
  }
}

function pureRegexDeclaration(node: ReviewNode) {
  return (
    node.type === 'VariableDeclaration' &&
    node.kind === 'const' &&
    node.declarations?.every((d) => d.id?.type === 'Identifier' && d.init?.type === 'RegExpLiteral')
  )
}

export function constant(node: ReviewNode) {
  if (node.type === 'VariableDeclaration' && node.kind === 'const' && node.declarations?.length === 1)
    return node.declarations[0]
}

export function byteArgument(node: ReviewNode) {
  if (
    node.type === 'CallExpression' &&
    method(node.callee, 'byteLength')?.name === 'Buffer' &&
    node.arguments?.length === 1
  )
    return node.arguments[0]
}

// Repeated invocations may be stateful. Never treat them as the same output
// in a hard failure. Only compare a simple call with one named argument.
function callKey(node: ReviewNode | undefined) {
  if (
    node?.type === 'CallExpression' &&
    node.callee?.type === 'Identifier' &&
    node.arguments?.length === 1 &&
    node.arguments[0].type === 'Identifier'
  )
    return `${node.callee.name}:${node.arguments[0].name}`
}

function callbackLines(fn: ReviewNode) {
  if (
    fn.type === 'ArrowFunctionExpression' &&
    fn.params?.length === 0 &&
    fn.body &&
    !Array.isArray(fn.body) &&
    Array.isArray(fn.body.body)
  )
    return fn.body.body
}

function comparison(call: ReviewNode, limits: Map<string, number>) {
  if (method(call.callee, 'ok')?.name !== 'assert') return
  const expr = call.arguments?.[0]
  if (expr?.type !== 'BinaryExpression' || !expr.left || !expr.right) return
  const { left, right, operator } = expr
  const n = right.name ? limits.get(right.name) : natural(right)
  if (n === undefined || !operator || !['<', '<=', '>', '>='].includes(operator)) return
  return { left, operator, n }
}

function bounds(fn: ReviewNode, limits: Map<string, number>) {
  const lines = callbackLines(fn)
  if (!lines) return
  const measurements = new Set<string>()
  const calls = new Map<string, string>()
  const ranges = new Map<string, { low: number; high: number; start: number }>()
  for (const line of lines) {
    const decl = constant(line)
    const name = decl?.id?.name
    if (name && decl?.init) {
      if (['Buffer', 'assert', 'test'].includes(name)) return
      const literal = natural(decl.init)
      if (literal !== undefined) limits.set(name, literal)
      else limits.delete(name)
      if (byteArgument(decl.init)) measurements.add(name)
      const key = callKey(decl.init)
      if (key) calls.set(name, key)
      continue
    }
    const call = line.expression
    if (line.type !== 'ExpressionStatement' || call?.callee?.object?.name !== 'assert') return
    const check = comparison(call, limits)
    if (!check || !line.loc) continue
    const { left, operator, n } = check
    const input = byteArgument(left)
    const certain = left.name && measurements.has(left.name)
    const key = certain ? left.name : input?.name ? calls.get(input.name) : callKey(input)
    if (!key) continue
    const end = line.loc.start.line
    const range = ranges.get(key) ?? { low: -Infinity, high: Infinity, start: end }
    if (operator.startsWith('<')) range.high = Math.min(range.high, n - Number(operator === '<'))
    else range.low = Math.max(range.low, n + Number(operator === '>'))
    if (range.low > range.high) {
      const callee = !certain ? key.split(':')[0] : undefined
      const repeated = callee && !lines.some((s) => constant(s)?.id?.name === callee)
      return {
        start: range.start,
        end,
        repeated: !certain,
        callee: repeated ? callee : undefined,
        minimum: range.low,
      }
    }
    ranges.set(key, range)
  }
}

// Only direct straight-line Node tests. Skip shadowed builtins, unrelated
// frameworks and conditional assertions. A warning never grants execution.
export function contradictoryBounds(statements: ReviewNode[]) {
  const bindings = new Set<string>()
  const limits = new Map<string, number>()
  for (const node of statements) {
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') bindNodeImports(node, bindings)
    const decl = constant(node)
    const size = natural(decl?.init)
    if (decl?.id?.name && size !== undefined) limits.set(decl.id.name, size)
    if (!bindings.has('assert') || !bindings.has('test') || node.type !== 'ExpressionStatement') continue
    const call = node.expression
    if (call?.type !== 'CallExpression' || call.callee?.name !== 'test' || call.arguments?.length !== 2)
      continue
    const conflict = bounds(call.arguments[1], new Map(limits))
    if (conflict) return conflict
  }
}
