import { method, type ReviewNode } from './draftAssertions.mts'

type Walk = (tree: unknown, visitor: { enter(node: ReviewNode, parent?: ReviewNode): void }) => void

function errorArgument(fn: ReviewNode) {
  const body = fn.body
  if (!body || Array.isArray(body) || !Array.isArray(body.body) || body.body.length !== 1) return
  const [stmt] = body.body
  if (stmt.type !== 'ThrowStatement') return
  let error = stmt.argument
  if (method(error?.callee, 'assign')?.name === 'Object') error = error?.arguments?.[0]
  if (error?.callee?.name === 'Error' && error.arguments?.length === 1) return error.arguments[0]
}

function onlyEmptyCalls(walk: Walk, statements: ReviewNode[], helper: ReviewNode) {
  let count = 0
  let escapes = false
  for (const statement of statements)
    walk(statement, {
      enter(node, parent) {
        if (node.type !== 'Identifier' || node.name !== helper.id?.name || node === helper.id) return
        if (parent?.type === 'CallExpression' && parent.callee === node && !parent.arguments?.length) count++
        else escapes = true
      },
    })
  return count > 0 && !escapes
}

// One private helper changed. Replacing the sole argument with the old literal
// must restore the entire throw, and every reference must be a zero-arg call.
export function unusedMessageDefault(
  walk: Walk,
  before: ReviewNode[],
  after: ReviewNode[],
  source: string,
  draft: string
) {
  if (before.length !== after.length) return
  for (const [index, fn] of after.entries()) {
    const old = before[index]
    if (
      fn.type !== 'FunctionDeclaration' ||
      old.type !== fn.type ||
      !fn.id?.name ||
      fn.id.name !== old.id?.name ||
      old.params?.length !== 0 ||
      fn.params?.length !== 1 ||
      fn.params[0].type !== 'AssignmentPattern'
    )
      continue
    const { left, right } = fn.params[0]
    const prev = errorArgument(old)
    const next = errorArgument(fn)
    if (
      left?.type !== 'Identifier' ||
      !left.name ||
      right?.type !== 'StringLiteral' ||
      prev?.type !== 'StringLiteral' ||
      right.value !== prev.value ||
      next?.type !== 'Identifier' ||
      next.name !== left.name ||
      !old.body ||
      Array.isArray(old.body) ||
      !fn.body ||
      Array.isArray(fn.body)
    )
      continue
    if (
      source.slice(0, old.start) !== draft.slice(0, fn.start) ||
      source.slice(old.end).trimEnd() !== draft.slice(fn.end).trimEnd() ||
      source.slice(old.body.start, prev.start) !== draft.slice(fn.body.start, next.start) ||
      source.slice(prev.end, old.end) !== draft.slice(next.end, fn.end)
    )
      return
    if (onlyEmptyCalls(walk, after, fn)) return fn.loc?.start.line
  }
}
