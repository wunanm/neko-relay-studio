import assert from 'node:assert/strict'
import { test } from 'node:test'
import ts from 'typescript'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = fileURLToPath(new URL('../../backend/src/orchestration/drivers', import.meta.url))
const folders = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
test('vendor modules depend only on their own adapter, shared interfaces and host services', () => {
  for (const owner of folders) {
    for (const item of readdirSync(path.join(root, owner), { recursive: true, encoding: 'utf8' })) {
      if (!/\.m[jt]s$/.test(item)) continue
      const filename = path.join(root, owner, item)
      const unit = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest)
      function visit(node: import('typescript').Node) {
        const module =
          ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
            ? node.moduleSpecifier
            : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
              ? node.arguments[0]
              : undefined
        if (module && ts.isStringLiteral(module) && module.text.startsWith('.')) {
          const location = path.resolve(path.dirname(filename), module.text)
          const [peer] = path.relative(root, location).split(path.sep)
          if (folders.includes(peer))
            assert.ok(peer === owner || peer === 'shared', `${filename} imports ${module.text}`)
          assert.ok(
            ![
              'store.mjs',
              'team.mjs',
              'agents.mjs',
              'bridges.mjs',
              'api.mjs',
              'runtime.mjs',
              'pools.mjs',
            ].includes(path.basename(location)),
            `${filename} imports ${module.text}`
          )
        }
        ts.forEachChild(node, visit)
      }
      visit(unit)
    }
  }
})
