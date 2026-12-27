import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import cleanup from './installer-cleanup.cts'

const entry = 'resources/app/desktop/main.mjs'
const extra = 'resources/app/backend/src/obsolete.mjs'
const legacy = 'resources/app/frontend/dist/assets/Old-B4v_L8WH.js'
function environment(t: import('node:test').TestContext) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'neko-upgrade-'))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const root = path.join(parent, 'App')
  const file = (key: string) => path.join(root, key)
  const put = (key: string, value = 'content') => {
    fs.mkdirSync(path.dirname(file(key)), { recursive: true })
    fs.writeFileSync(file(key), value)
  }
  put('neko.exe')
  put(entry)
  const next = cleanup.manifest(root)
  return { root, parent, put, file, next }
}
test('pre-inventory upgrade archives only known legacy files and preserves local tools and documents', (t) => {
  const { root, parent, put, file, next } = environment(t)
  const old = [
    legacy,
    'resources/app/backend/src/codexText.mjs',
    'resources/app/frontend/node_modules/esbuild/lib/main.js',
    'resources/app/frontend/dist/sprites/fish-rice.png',
  ]
  const keep = [
    'resources/app/backend/src/agy.exe',
    'resources/app/frontend/dist/assets/custom.js',
    'UserData/data/tasks.json',
    'resources/app/frontend/node_modules/user/package.json',
    'other/file.txt',
  ]
  for (const key of [...old, ...keep]) put(key)
  assert.equal(cleanup.reconcile(root, next, true), old.length)
  const archive = fs.readdirSync(parent).find((n) => n.startsWith('Neko-retired-'))
  assert(archive)
  for (const key of old) {
    assert(!fs.existsSync(file(key)))
    assert.equal(fs.readFileSync(path.join(parent, archive, key), 'utf8'), 'content')
  }
  for (const key of keep) assert(fs.existsSync(file(key)))
  assert.equal(cleanup.reconcile(root, next, true), 0)
})
test('new inventory handles stale modules and locales, not edited files, links or manifest traversal', (t) => {
  const { root, parent, put, file, next } = environment(t)
  put(extra)
  put('locales/old.pak')
  put('resources/app/backend/src/edited.mjs')
  const old = cleanup.manifest(root)
  put('resources/app/backend/src/edited.mjs', 'custom')
  fs.writeFileSync(path.join(parent, 'keep.txt'), 'content')
  old.files['../keep.txt'] = old.files[extra]
  put('neko-runtime.json', JSON.stringify(old))
  assert.equal(cleanup.reconcile(root, next, true), 2)
  assert(fs.existsSync(file('resources/app/backend/src/edited.mjs')))
  assert(fs.existsSync(path.join(parent, 'keep.txt')))
  assert(!fs.existsSync(file(extra)))
  assert(!fs.existsSync(file('locales/old.pak')))
  assert(!fs.readdirSync(parent).some((name) => name.startsWith('Neko-retired-')))
})
test('fresh installation never sweeps files and incomplete replacement cannot retire old files', (t) => {
  const { root, put, file, next } = environment(t)
  put(legacy)
  assert.equal(cleanup.reconcile(root, next, false), 0)
  put(entry, 'corrupted')
  assert.throws(() => cleanup.reconcile(root, next, true), /Incomplete installation/)
  assert(fs.existsSync(file(legacy)))
})
test('runtime junctions cannot redirect retirement', (t) => {
  const { root, parent, put, file, next } = environment(t)
  put(legacy)
  const other = path.join(parent, 'other')
  fs.mkdirSync(other)
  fs.symlinkSync(other, file('resources/app/directory'), 'junction')
  assert.throws(() => cleanup.reconcile(root, next, true), /link/)
  assert(fs.existsSync(file(legacy)))
})
test('only previously shipped notices are managed and invalid target inventories cannot retire documents', (t) => {
  const { root, put, file, next } = environment(t)
  const notices = 'resources/app/docs/OSS-NOTICES.txt'
  const notes = 'resources/app/docs/personal.txt'
  put(notices)
  put(notes)
  put('neko-runtime.json', JSON.stringify(cleanup.manifest(root)))
  assert.throws(() => cleanup.reconcile(root, { ...next, files: {} }, true), /Invalid Neko inventory/)
  assert.ok(fs.existsSync(file(notices)))
  assert.equal(cleanup.reconcile(root, next, true), 1)
  assert.ok(!fs.existsSync(file(notices)))
  assert.ok(fs.existsSync(file(notes)))
})
test('a failed inventory publication reverses all staged moves', (t) => {
  const { root, put, file, next } = environment(t)
  put(legacy)
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (src: string, dest: string) => {
    if (String(dest).endsWith('neko-runtime.json')) throw Error('busy')
    return rename(src, dest)
  })
  assert.throws(() => cleanup.reconcile(root, next, true), /busy/)
  assert(fs.existsSync(file(legacy)))
})
