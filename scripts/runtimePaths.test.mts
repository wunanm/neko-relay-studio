import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runtimePaths } from './runtimePaths.mts'

const file = import.meta.filename
const source = './runtimePaths.mts'
const output = './runtimePaths.mjs'
test('only executable module specifiers are translated to built entry points', () => {
  const code = [
    "import { runtimePaths } from './runtimePaths.mts'",
    "export * from './runtimePaths.mts'",
    "import('./runtimePaths.mts')",
    "import(flag?'./runtimePaths.mts':'./missing.mts')",
    "require('./runtimePaths.mts')",
    "require.resolve('./runtimePaths.mts')",
    "new Worker(new URL('./runtimePaths.mts',import.meta.url))",
    "new URL('runtimePaths.mts',import.meta.url)",
    "path.join(import.meta.dirname,'runtimePaths.mts')",
  ].join('\n')
  assert.equal(runtimePaths(code, file), code.replaceAll('runtimePaths.mts', 'runtimePaths.mjs'))
})
test('data, comments, non-local imports and missing or computed targets survive verbatim', () => {
  const code = [
    "const value='./runtimePaths.mts'",
    "// import './runtimePaths.mts'",
    'const data="export * from \'./runtimePaths.mts\'"',
    "new URL('./runtimePaths.mts','https://example.invalid/')",
    "import('runtimePaths.mts')",
    "import('./missing.mts')",
    "console.log('./runtimePaths.mts')",
    "const n=path.join(base,'runtimePaths.mts')",
    "import(flag==='./runtimePaths.mts'?other:path)",
  ].join('\n')
  assert.equal(runtimePaths(code, file), code)
  assert.equal(runtimePaths(`import '${source}'`, file), `import '${output}'`)
})

test('production imports must resolve against the distributed protocol bundle', () => {
  const production = file.replace('.test.mts', '.mts')
  const internal = '../packages/protocol/tableBackground.mts'
  for (const text of ["import {tableMaterial} from '", "export * from '", "import('", "require('"]) {
    const specifier = text + internal + (text.endsWith("('") ? "')" : "'")
    assert.throws(() => runtimePaths(specifier, production), /protocol\/index/)
  }
  assert.throws(
    () => runtimePaths("import '../packages/protocol/unknown.mts'", production),
    /protocol\/index/
  )
  assert.throws(
    () => runtimePaths("new URL('../packages/protocol/phone.mts',import.meta.url)", production),
    /protocol\/index/
  )
  assert.match(
    runtimePaths(`import type {TableBackground} from '${internal}'`, production),
    /tableBackground\.mjs/
  )
  assert.match(
    runtimePaths("import {tableMaterial} from '../packages/protocol/index.mts'", production),
    /index\.mjs/
  )
})
