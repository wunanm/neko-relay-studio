import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'

test('backend runtime keeps built-in provider identifiers inside drivers', () => {
  const src = path.resolve(import.meta.dirname, '../backend/src')
  const names = new Set([
    'codex',
    'bailian',
    'dsh',
    'deepseek',
    'gpt',
    'gemini',
    'kimi',
    'antigravity',
    'claude',
    'opencode',
  ])
  const found: string[] = []
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (
      !entry.isFile() ||
      !entry.name.endsWith('.mts') ||
      /(?:Test|\.test|\.d|Fixture|benchmark)\.mts$/.test(entry.name)
    )
      continue
    const file = path.join(entry.parentPath, entry.name)
    const rel = path.relative(src, file).split(path.sep).join('/')
    if (rel.startsWith('orchestration/drivers/')) continue
    const text = readFileSync(file, 'utf8')
    const normalized = text.toLowerCase()
    if (![...names].some((name) => normalized.includes(name))) continue
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    function visit(node: ts.Node) {
      if (ts.isStringLiteralLike(node) && names.has(node.text.toLowerCase()))
        found.push(`${rel}:${ast.getLineAndCharacterOfPosition(node.getStart()).line + 1}`)
      ts.forEachChild(node, visit)
    }
    visit(ast)
  }
  assert.deepEqual(found, [])
})
