import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import ts from 'typescript'

const protocolDir = resolve(import.meta.dirname, '../packages/protocol')
const protocolIndex = resolve(protocolDir, 'index.mts')

function typeOnly(parent: ts.Node) {
  if (ts.isImportDeclaration(parent)) return parent.importClause?.isTypeOnly
  return ts.isExportDeclaration(parent) && parent.isTypeOnly
}

function moduleUrl(node: ts.Expression | undefined) {
  return (
    !!node &&
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'url' &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.name.text === 'meta'
  )
}
function runtimeReference(node: ts.StringLiteralLike) {
  let child: ts.Node = node
  while (ts.isConditionalExpression(child.parent) && child !== child.parent.condition) child = child.parent
  const parent = child.parent
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node
  if (ts.isExternalModuleReference(parent)) return parent.expression === node
  if (ts.isNewExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === 'URL') {
    return parent.arguments?.[0] === node && moduleUrl(parent.arguments?.[1])
  }
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    ts.isIdentifier(parent.expression.expression) &&
    parent.expression.expression.text === 'path' &&
    ['join', 'resolve'].includes(parent.expression.name.text) &&
    parent.arguments.length === 2 &&
    parent.arguments[1] === child
  ) {
    const origin = parent.arguments[0]
    return (
      ts.isPropertyAccessExpression(origin) &&
      origin.name.text === 'dirname' &&
      ts.isMetaProperty(origin.expression) &&
      origin.expression.keywordToken === ts.SyntaxKind.ImportKeyword
    )
  }
  if (!ts.isCallExpression(parent) || parent.arguments[0] !== child) return false
  const target = parent.expression
  return (
    target.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(target) && target.text === 'require') ||
    (ts.isPropertyAccessExpression(target) &&
      ts.isIdentifier(target.expression) &&
      target.expression.text === 'require' &&
      target.name.text === 'resolve')
  )
}

// Edit just the literal spans. Re-printing an entire module changes line numbers,
// shebangs and comments. Data strings and template expressions must stay intact.
export function runtimePaths(code: string, file: string) {
  if (!code.includes('.mts') && !code.includes('.cts')) return code
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const parts: string[] = []
  let offset = 0
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && runtimeReference(node)) {
      const name = node.text
      const barePath =
        !name.includes('/') &&
        (ts.isNewExpression(node.parent) ||
          (ts.isCallExpression(node.parent) && node.parent.arguments[1] === node))
      if ((!barePath && !/^\.{1,2}\//.test(name)) || !/\.[mc]ts$/.test(name) || name.endsWith('.d.mts'))
        return
      const target = resolve(dirname(file), name)
      // Only the public bundle is distributed. Source tests may inspect private schemas.
      if (
        dirname(target) === protocolDir &&
        target !== protocolIndex &&
        !file.endsWith('.test.mts') &&
        !typeOnly(node.parent)
      )
        throw Error(`协议运行时必须从 packages/protocol/index.mts 导入，发现 ${name} in ${file}`)
      if (!existsSync(target)) return
      const end = node.getEnd() - 1
      if (code.slice(end - 2, end) !== 'ts') throw Error(`Unsupported escaped module suffix in ${file}`)
      parts.push(code.slice(offset, end - 2), 'js')
      offset = end
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return parts.length ? parts.join('') + code.slice(offset) : code
}
