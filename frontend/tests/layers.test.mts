import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('../../', import.meta.url))
const source = path.join(root, 'backend', 'src')
const orchestration = path.join(source, 'orchestration')
const drivers = path.join(orchestration, 'drivers')
const legacy = path.join(source, 'legacy')
const adapter = path.join(legacy, 'archiveReader.mts')
const format = path.join(legacy, 'tasks.mts')
const relative = (file: string) => path.relative(root, file).split(path.sep).join('/')
const inside = (folder: string, file: string) => file.startsWith(folder + path.sep)
function files(folder: string) {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(?:[cm]?[jt]s|tsx?)$/.test(file))
    .map((file) => path.join(folder, file))
}
const dependencies = new Map()
function imports(file: string) {
  if (dependencies.has(file)) return dependencies.get(file)
  const results: string[] = []
  const unit = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
  function record(specifier: import('typescript').Node | undefined) {
    if (!specifier || !ts.isStringLiteralLike(specifier)) {
      if (inside(drivers, file) || inside(legacy, file))
        assert.fail(`Untraceable import in ${relative(file)}`)
      return
    }
    const spec = specifier.text.split(/[?#]/)[0]
    if (spec.startsWith('.')) results.push(path.resolve(path.dirname(file), spec))
    else if (spec.startsWith('file:')) results.push(fileURLToPath(spec))
    else if (path.isAbsolute(spec)) results.push(path.normalize(spec))
  }
  function visit(node: import('typescript').Node) {
    // Match the runtime graph that used to be inspected after stripping TS.
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) record(node.moduleSpecifier)
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) record(node.moduleSpecifier)
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    )
      record(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(unit)
  dependencies.set(file, results)
  return results
}
test('drivers have no direct or transitive dependency on the orchestration layer', () => {
  const visited = new Set()
  function walk(file: string, chain: string[]) {
    if (visited.has(file)) return
    visited.add(file)
    for (const next of imports(file)) {
      const trail = [...chain, relative(next)]
      assert.ok(!inside(orchestration, next) || inside(drivers, next), trail.join(' -> '))
      if (inside(source, next) && /\.[cm]?[jt]s$/.test(next)) {
        walk(next, trail)
      }
    }
  }
  const modules = files(drivers).filter((file) => !file.endsWith('.d.mts'))
  assert.ok(modules.length > 0)
  for (const name of modules) walk(name, [relative(name)])
})
test('only the archive reader can import the immutable legacy task format', () => {
  const desktop = path.join(root, 'desktop')
  const all = [
    ...files(source),
    ...files(path.join(root, 'backend', 'scripts')),
    ...files(path.join(root, 'frontend', 'src')),
    ...files(path.join(root, 'scripts')),
    ...files(path.join(desktop, 'scripts')),
    ...readdirSync(desktop)
      .filter((name) => name.endsWith('.mts'))
      .map((name) => path.join(desktop, name)),
  ]
  const owners = new Set()
  for (const file of all) {
    for (const dep of imports(file)) {
      if (dep === format) owners.add(relative(file))
    }
  }
  assert.deepEqual([...owners], [relative(adapter)])
  for (const file of [format]) {
    const unit = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    function check(node: import('typescript').Node) {
      if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
        assert.ok(ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier))
        assert.equal(node.moduleSpecifier.text, 'node:fs/promises')
        const bindings = node.importClause?.namedBindings
        assert.ok(!node.importClause?.name && bindings && ts.isNamedImports(bindings))
        assert.deepEqual(
          bindings.elements.map((item) => (item.propertyName ?? item.name).text),
          ['readFile']
        )
      }
      if (ts.isCallExpression(node))
        assert.ok(
          node.expression.kind !== ts.SyntaxKind.ImportKeyword && node.expression.getText(unit) !== 'require'
        )
      ts.forEachChild(node, check)
    }
    check(unit)
  }
})
test('phase four entry points stay thin and retired write paths stay absent', () => {
  const at = (name: string) => path.join(root, name)
  for (const [entry, limit] of Object.entries({
    'backend/src/orchestration/engine.mts': 450,
    'backend/src/orchestration/api.mts': 500,
    'frontend/src/components/CoreDesk.tsx': 450,
    'frontend/src/components/TextTaskFields.tsx': 500,
    'frontend/src/App.tsx': 350,
  })) {
    const count = readFileSync(at(entry), 'utf8').trimEnd().split('\n').length
    assert.ok(count <= limit, `${entry} exceeds ${limit} lines`)
  }
  for (const removed of [
    'backend/src/orcaEngine.mts',
    'frontend/src/components/TaskConsultation.tsx',
    'frontend/src/components/CrewRoom.tsx',
  ]) {
    assert.equal(existsSync(at(removed)), false, removed)
  }
  const shell = readFileSync(at('frontend/src/channels/AppShell.tsx'), 'utf8')
  assert.doesNotMatch(shell, /channels\.running\s*\(|neko:channel-activity/)
})

test('scheduling and worker policy is provider independent', () => {
  const files = ['turnWorker', 'engine/turnExecutor', 'engine/reservation', 'scheduler', 'flights', 'bayes']
  const vendor =
    /(?:codex|openai|chatgpt|anthropic|bailian|antigravity|moonshot|gemini|claude|deepseek|gpt|kimi|qwen|haiku|hydrogen|sonnet|dsh|agy\b|neko:|neko_(?:quota|login|hourly|weekly|missing|model))/i
  for (const name of files) {
    const file = path.join(orchestration, `${name}.mts`)
    const unit = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    function check(node: import('typescript').Node) {
      if (
        ts.isStringLiteralLike(node) ||
        ts.isRegularExpressionLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        assert.doesNotMatch(node.text, vendor, `${relative(file)} ${node.text}`)
      }
      ts.forEachChild(node, check)
    }
    check(unit)
  }
})
test('protocol and backend never resolve dependencies from the frontend install', () => {
  for (const file of [...files(source), ...files(path.join(root, 'packages', 'protocol'))]) {
    if (relative(file).includes('/node_modules/')) continue
    assert.doesNotMatch(readFileSync(file, 'utf8'), /frontend[\\/]+node_modules/, relative(file))
    for (const dep of imports(file))
      assert.ok(!inside(path.join(root, 'frontend', 'node_modules'), dep), relative(file))
  }
})
test('legacy runtime modules are read only and entered through lazy imports', () => {
  for (const file of files(legacy)) {
    if (file.endsWith('SmokeTest.mts') || file === format) continue
    const unit = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    function check(node: import('typescript').Node) {
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
        assert.ok(ts.isStringLiteral(node.moduleSpecifier))
        assert.ok(
          ['node:path', './tasks.mts', './store.mts', '../storage.mts'].includes(node.moduleSpecifier.text),
          relative(file)
        )
        if (node.moduleSpecifier.text === '../storage.mts')
          assert.doesNotMatch(node.getText(unit), /atomicWrite|[*]/)
      }
      if (ts.isCallExpression(node))
        assert.ok(
          node.expression.kind !== ts.SyntaxKind.ImportKeyword && node.expression.getText(unit) !== 'require'
        )
      ts.forEachChild(node, check)
    }
    check(unit)
  }
  for (const file of [...files(source), path.join(root, 'desktop', 'profileStore.mts')]) {
    if (inside(legacy, file) || file.endsWith('.test.mts')) continue
    const text = readFileSync(file, 'utf8')
    if (!text.includes('legacy/')) continue
    const unit = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
    for (const stmt of unit.statements) {
      if (
        (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly)
      )
        assert.doesNotMatch(stmt.getText(unit), /legacy\//, relative(file))
    }
  }
})
