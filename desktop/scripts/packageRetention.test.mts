import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, readFile, writeFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { trimPackages } from '../packageRetention.mts'

async function fixture(t: import('node:test').TestContext) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'neko-retention-'))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }))
  const target = path.join(base, 'UserData')
  const profile = path.join(base, 'Neko Relay Studio')
  const root = path.join(profile, 'maintenance')
  const cache = path.join(target, 'maintenance', 'packages')
  await mkdir(cache, { recursive: true })
  await symlink(target, profile, process.platform === 'win32' ? 'junction' : 'dir')
  const alias = (file: string) => path.join(profile, path.relative(target, file))
  const load = async (file: string) => ({ release: JSON.parse(await readFile(file, 'utf8')) })
  async function seed(version: string) {
    const sha256 = createHash('sha256').update(version).digest('hex')
    const name = `Neko-Relay-Studio-${version}-win-x64.exe`
    const file = path.join(cache, sha256, name)
    const source = `${file}.update.json`
    await mkdir(path.dirname(file))
    await writeFile(file, version)
    await writeFile(source, JSON.stringify({ version, name, sha256, size: version.length }))
    return { file, source, version, sha256 }
  }
  const live = await seed('4.0.0')
  const previous = await seed('3.0.0')
  const obsolete = await seed('1.0.0')
  return {
    root,
    cache,
    seed,
    alias,
    load,
    obsolete,
    state: { installed: live.sha256, version: live.version, previous },
  }
}

test('package retention / real previous path and profile junction refer to the same verified cache', async (t) => {
  const { root, cache, seed, alias, load, obsolete, state } = await fixture(t)
  const feed = await seed('2.0.0')
  const staged = await seed('5.0.0')
  const result = await trimPackages(root, { ...state, source: alias(feed.source) }, load, {
    file: alias(staged.file),
  })
  assert.deepEqual(result, { count: 1, bytes: obsolete.version.length })
  assert.deepEqual(
    (await readdir(cache)).sort(),
    [feed.sha256, staged.sha256, state.installed, state.previous.sha256].sort()
  )
  const fallback = await trimPackages(
    root,
    { ...state, source: feed.source, previous: { ...state.previous, source: alias(state.previous.source) } },
    load,
    { file: staged.file }
  )
  assert.deepEqual(fallback, { count: 0, bytes: 0 })
})

test('package retention / unrelated roots, traversal and redirected hash folders cannot authorize cleanup', async (t) => {
  const { root, cache, load, alias, state } = await fixture(t)
  const unrelated = path.join(
    path.dirname(cache),
    'external',
    state.previous.sha256,
    path.basename(state.previous.source)
  )
  const traversal =
    path.dirname(alias(state.previous.source)) +
    path.sep +
    'nested' +
    path.sep +
    '..' +
    path.sep +
    path.basename(state.previous.source)
  for (const source of [unrelated, traversal]) {
    assert.equal(
      (await trimPackages(root, { ...state, previous: { ...state.previous, source } }, load)).count,
      0
    )
  }
  assert.equal((await readdir(cache)).length, 3)
  const redirect = path.join(cache, 'a'.repeat(64))
  await symlink(
    path.dirname(state.previous.source),
    redirect,
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  assert.equal((await trimPackages(root, state, load)).count, 1)
  assert.equal((await readdir(redirect)).length, 2)
})
