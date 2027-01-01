import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { trimPackages } from '../packageRetention.mts'
import { desktopProfile } from '../startupPolicy.mts'

async function fixture(t: import('node:test').TestContext, suffix = 'win-x64.exe') {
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
    const name = `Neko-Relay-Studio-${version}-${suffix}`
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

for (const suffix of ['linux-x64.deb', 'darwin-arm64.dmg', 'win-arm64.exe'])
  test(`package retention keeps installed and rollback ${suffix}`, async (t) => {
    const { root, cache, state, load } = await fixture(t, suffix)
    assert.equal((await trimPackages(root, state, load)).count, 1)
    assert.deepEqual((await readdir(cache)).sort(), [state.installed, state.previous.sha256].sort())
  })

for (const suffix of ['linux-x64.deb', 'darwin-arm64.dmg'])
  test(`package retention / verify and remove signed runtime sidecar for ${suffix}`, async (t) => {
    const { root, cache, state, load, seed, obsolete } = await fixture(t, suffix)
    const unknown = await seed('0.5.0')
    const malformed = await seed('0.4.0')
    const missing = await seed('0.3.0')
    for (const hash of [
      state.installed,
      state.previous.sha256,
      obsolete.sha256,
      unknown.sha256,
      malformed.sha256,
      missing.sha256,
    ]) {
      const folder = path.join(cache, hash)
      const manifest = (await readdir(folder)).find((n) => n.endsWith('.update.json'))
      assert.ok(manifest)
      const source = path.join(folder, manifest)
      const { release } = await load(source)
      const body = JSON.stringify({ runtime: release.version })
      const runtimeSha256 = createHash('sha256').update(body).digest('hex')
      await writeFile(source, JSON.stringify({ ...release, runtimeSha256 }))
      if (hash !== missing.sha256)
        await writeFile(
          path.join(folder, `${release.name}.runtime.json`),
          hash === malformed.sha256 ? 'modified' : body
        )
      if (hash === unknown.sha256) await writeFile(path.join(folder, 'notes.txt'), 'private')
    }
    assert.deepEqual(await trimPackages(root, state, load), { count: 1, bytes: obsolete.version.length })
    assert.deepEqual(
      (await readdir(cache)).sort(),
      [state.installed, state.previous.sha256, unknown.sha256, malformed.sha256, missing.sha256].sort()
    )
    assert.equal((await readdir(path.dirname(unknown.file))).length, 4)
    assert.equal((await readdir(path.dirname(malformed.file))).length, 3)
    assert.equal((await readdir(path.dirname(missing.file))).length, 2)
  })

test('Windows startup / a redirected profile uses the actual folder without losing old package paths', async (t) => {
  const { root, cache, seed, alias, load, obsolete, state } = await fixture(t)
  const profile = desktopProfile(path.dirname(root), 'win32')
  const real = await realpath(path.dirname(path.dirname(cache)))
  assert.equal(profile, real)
  assert.throws(() => desktopProfile('relative', 'win32'), /NEKO_HOME/)
  const feed = await seed('2.0.0')
  const previous = { ...state.previous, source: alias(state.previous.source) }
  const result = await trimPackages(
    path.join(profile, 'maintenance'),
    { ...state, previous, source: alias(feed.source) },
    load,
    undefined,
    root
  )
  assert.deepEqual(result, { count: 1, bytes: obsolete.version.length })
  assert.deepEqual(
    (await readdir(cache)).sort(),
    [feed.sha256, state.installed, state.previous.sha256].sort()
  )
})
