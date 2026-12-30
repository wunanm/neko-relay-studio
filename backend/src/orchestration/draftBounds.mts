import { createHash } from 'node:crypto'
import path from 'node:path'
import type { JobState } from '../contracts.mjs'
import { byteArgument, constant, method, natural, type ReviewNode } from './draftAssertions.mts'

function statements(node?: ReviewNode) {
  const block = node?.body
  if (block && !Array.isArray(block) && Array.isArray(block.body)) return block.body
}

// Permit one direct wrapper that returns the imported value unchanged.
// Refuse shadowed parameters, mutable wrappers and transformed results.
function forwarded(body: ReviewNode[], callee: string) {
  const wrapper = body.find((s) => s.type === 'FunctionDeclaration' && s.id?.name === callee)
  if (!wrapper) return callee
  const lines = statements(wrapper)
  if (lines?.length !== 1 || lines[0].type !== 'ReturnStatement') return
  const call = lines[0].argument
  if (call?.type !== 'CallExpression' || call.callee?.type !== 'Identifier') return
  const name = call.callee.name
  if (wrapper.params?.every((p) => p.type === 'Identifier' && p.name !== name)) return name
}

function pinnedImport(project: JobState['project'], file: string, body: ReviewNode[], local: string) {
  for (const s of body) {
    if (s.type !== 'ImportDeclaration' || s.importKind === 'type') continue
    const spec = s.specifiers?.find((n) => n.type === 'ImportSpecifier' && n.local?.name === local)
    if (!spec?.imported?.name || spec.importKind === 'type') continue
    const src = s.source?.value
    if (typeof src !== 'string' || !/^\.\/[\w.-]+\.[cm]?[jt]s$/.test(src)) return
    const ref = path.posix.join(path.posix.dirname(file), src)
    if (!project.references?.includes(ref) || project.files?.includes(ref)) return
    const value = project.source?.[ref]
    if (
      typeof value !== 'string' ||
      createHash('sha256').update(value).digest('hex') !== project.baseline?.[ref]
    )
      return
    return { name: spec.imported.name, value }
  }
}

function localValue(decl: ReviewNode, limits: Map<string, number>, strings: Set<string>) {
  const name = decl.id?.name
  if (!name) {
    if (decl.id?.type !== 'ObjectPattern') return false
    for (const item of decl.id.properties ?? []) {
      const local = (item.value as ReviewNode | undefined)?.name
      if (!local) return false
      limits.delete(local)
    }
    return true
  }
  limits.delete(name)
  const literal = natural(decl.init)
  if (literal !== undefined) limits.set(name, literal)
  if (method(decl.init?.callee, 'stringify')?.name === 'JSON') strings.add(name)
  return true
}

// Recognize only a literal bound on UTF-8 bytes of a local immutable
// serialization. Any other return, alternate branch or statement ends proof.
function allReturnsBelow(fn: ReviewNode, limits: Map<string, number>, minimum: number) {
  const lines = statements(fn)
  if (
    !lines ||
    !fn.params?.every(
      (p) => p.type === 'Identifier' || (p.type === 'AssignmentPattern' && p.left?.type === 'Identifier')
    )
  )
    return false
  const strings = new Set<string>()
  for (const p of fn.params) limits.delete(p.name ?? p.left?.name ?? '')
  for (const [i, line] of lines.entries()) {
    const decl = constant(line)
    if (decl) {
      if (!localValue(decl, limits, strings)) return false
      continue
    }
    const test = line.test
    if (line.type !== 'IfStatement' || line.alternate || !test?.left || !test.right) return false
    const name = byteArgument(test.left)?.name
    if (!name || !strings.has(name)) return false
    const limit = test.right.name ? limits.get(test.right.name) : natural(test.right)
    if (limit === undefined || limit > minimum) return false
    const branch = line.consequent
    if (test.operator === '<' && branch?.type === 'ReturnStatement' && branch.argument?.name === name)
      continue
    const next = lines[i + 1]
    return (
      test.operator === '>=' &&
      branch?.type === 'ThrowStatement' &&
      i === lines.length - 2 &&
      next?.type === 'ReturnStatement' &&
      next.argument?.name === name
    )
  }
  return false
}

// Do not infer purity from a function name. Instead prove every successful
// return is below the asserted lower bound, using only an approved snapshot.
export function excludesOutput(
  project: JobState['project'],
  file: string,
  body: ReviewNode[],
  callee: string,
  minimum: number,
  parse: (source: string) => ReviewNode[]
) {
  const local = forwarded(body, callee)
  if (!local) return false
  const source = pinnedImport(project, file, body, local)
  if (!source) return false
  const limits = new Map<string, number>()
  for (const node of parse(source.value)) {
    const decl = constant(node)
    const n = natural(decl?.init)
    if (decl?.id?.name && n !== undefined) limits.set(decl.id.name, n)
    const fn = node.declaration
    if (
      node.type === 'ExportNamedDeclaration' &&
      fn?.type === 'FunctionDeclaration' &&
      fn.id?.name === source.name
    )
      return allReturnsBelow(fn, limits, minimum)
  }
  return false
}
