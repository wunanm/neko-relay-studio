import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildModules } from './moduleBuild.mts'

// Use the test itself so this name exists under both the repo and backend working directories.
const here = path
  .relative(process.cwd(), fileURLToPath(import.meta.url))
  .split(path.sep)
  .join('/')

test('a matching file on disk cannot redirect a snapshot entry to a different key', async () => {
  const files = {
    [here]: 'export const onlyInMemory: number = 42',
    [`./${here}`]: 'export const invalid = ;',
  }
  const result = await buildModules(files, [here], undefined, { isolated: true })
  assert.equal(result.status, 'passed', result.failure?.summary)
  assert.deepEqual(result.entries, [here])
  assert.match(result.program ?? '', /onlyInMemory/)
})

test('an existing sibling on disk is unavailable unless included in the snapshot', async () => {
  const name = path.posix.basename(here).replace('.test.', '.')
  const sibling = path.posix.join(path.posix.dirname(here), name)
  const previous = { [here]: 'export const x = 1' }
  const files = { [here]: `export { x } from './${name}'` }
  const missing = await buildModules(files, [here], undefined, { previous })
  assert.equal(missing.status, 'failed')
  assert.match(missing.failure?.summary ?? '', /快照中缺少/)
  assert.deepEqual(missing.failure?.paths, [here])
  const included = await buildModules({ ...files, [sibling]: previous[here] }, [here, sibling])
  assert.equal(included.status, 'passed', included.failure?.summary)
  assert.equal(included.modules, 2)
  assert.equal(included.outputs?.length, 2)
  assert.deepEqual(included.external, [])
})

test('entry mapping preserves syntax diagnostics and isolated dependency restrictions', async () => {
  const invalid = await buildModules({ [here]: 'export const x = ;' }, [here])
  assert.equal(invalid.status, 'failed')
  assert.deepEqual(invalid.failure?.paths, [here])
  const files = { [here]: "import 'unapproved-package'" }
  const isolated = await buildModules(files, [here], undefined, { isolated: true })
  assert.equal(isolated.status, 'failed')
  assert.match(isolated.failure?.summary ?? '', /隔离函数不加载外部模块/)
})
