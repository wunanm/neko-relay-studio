import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { reconFileValidator, validateWorkspaceFile } from '../handoffBuilder.mts'

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'neko-recon-parent-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const parent = path.join(root, 'src')
  await fs.mkdir(parent)
  const names = Array.from({ length: 6 }, (_, i) => `src/file${i}.ts`)
  await Promise.all(names.map((name) => fs.writeFile(path.join(root, name), 'export const label = 42')))
  return { root, parent, names }
}

test('automatic recon shares only concurrent parent checks and always checks each leaf', async (t) => {
  const { root, parent, names } = await fixture(t)
  const stat = t.mock.method(fs, 'lstat')
  const physical = t.mock.method(fs, 'realpath')
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  const calls = (file: string) => [
    stat.mock.calls.filter((c) => c.arguments[0] === file).length,
    physical.mock.calls.filter((c) => c.arguments[0] === file).length,
  ]
  const check = reconFileValidator(root)
  await Promise.all(names.map(check))
  assert.deepEqual(calls(parent), [1, 1])
  assert.deepEqual(calls(root), [1, 1])
  for (const name of names) assert.deepEqual(calls(path.join(root, name)), [1, 1])
  await Promise.all([check(names[0]), check(names[0])])
  assert.deepEqual(calls(parent), [2, 2])
  assert.deepEqual(calls(path.join(root, names[0])), [3, 3])
  await Promise.all([
    check(names[0]),
    reconFileValidator(root)(names[1]),
    validateWorkspaceFile(root, names[2]),
  ])
  assert.deepEqual(calls(parent), [5, 5])
})

test('automatic recon still refuses forbidden leaves, hard links and substituted directories', async (t) => {
  const { root, parent, names } = await fixture(t)
  const check = reconFileValidator(root, [path.join(root, names[1])])
  await fs.link(path.join(root, names[2]), path.join(root, 'alias.ts'))
  const results = await Promise.allSettled([
    check(names[0]),
    check(names[1]),
    check(names[2]),
    check('src/.env'),
    check('../escape.ts'),
  ])
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'rejected', 'rejected', 'rejected', 'rejected']
  )
  const moved = path.join(root, 'original')
  await fs.rename(parent, moved)
  await fs.symlink(moved, parent, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(check(names[0]), /符号链接|目录联接/)
  await fs.unlink(parent)
  await fs.rename(moved, parent)
  assert.equal((await check(names[0])).absolute, path.join(root, names[0]))
})
