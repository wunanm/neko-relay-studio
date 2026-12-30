import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile, symlink, utimes } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { cleanWorkspace } from './clean-workspace.mts'

test('preview counts marked completed sandboxes, retains three per category and ignores active runs', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'neko-clean-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const verification = path.join(base, 'Verification')
  const now = Date.now()
  for (let i = 0; i < 6; i++) {
    const name = `merge-ui-abcde${i}`
    const dir = path.join(verification, name)
    await mkdir(dir, { recursive: true })
    const at = new Date(now - (10 - i) * 86400000)
    const marker = path.join(dir, '.neko-complete')
    if (i !== 0) {
      await writeFile(marker, name)
      await utimes(marker, at, at)
    }
    if (i === 1) {
      const pid = path.join(dir, 'active.pid')
      await writeFile(pid, String(process.pid))
      await utimes(pid, at, at)
    }
    await utimes(dir, at, at)
  }
  const keep: string[] = []
  const preview: { path: string; modified: string; bytes: number; digest: string }[] = []
  const selected = await cleanWorkspace(base, true, now, { verification, keep, preview, ageHours: 1 })
  assert.equal(keep.length, 3)
  assert.deepEqual(selected, [path.join('Verification', 'merge-ui-abcde2')])
  assert.equal(preview[0].bytes, 'merge-ui-abcde2'.length)
  await assert.rejects(cleanWorkspace(base, false, now, { verification, expected: [], ageHours: 1 }))
  assert.deepEqual(
    await cleanWorkspace(base, false, now, { verification, expected: preview, ageHours: 1 }),
    selected
  )
})

test('cleanup / keeps budgets, fresh content, unrelated directories, junctions and ticketed stages', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'neko-clean-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const now = Date.now()
  const old = new Date(now - 8 * 86400000)
  const build = path.join(base, 'desktop/build')
  const relay = path.join(base, '.relay')
  await mkdir(relay)
  for (const name of [
    'budgets',
    'installed-123456',
    'preview-win-123456',
    'cloudwave-v230',
    'payload-453212',
    'payload-other',
    'preview-win-654321',
  ]) {
    const dir = path.join(build, name)
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, 'evidence')
    await writeFile(file, 'keep')
    if (name !== 'preview-win-123456') await utimes(file, old, old)
    if (name === 'preview-win-654321') await symlink(relay, path.join(dir, 'redirect'), 'junction')
    await utimes(dir, old, old)
  }
  await writeFile(path.join(build, '.neko-retire-payload-453212.json'), '{}')
  for (const name of ['one.log', 'two.log', 'user.json']) {
    const file = path.join(relay, name)
    await writeFile(file, 'keep')
    if (name !== 'two.log') await utimes(file, old, old)
  }
  const expected = ['.relay/one.log', 'desktop/build/installed-123456', 'desktop/build/cloudwave-v230']
    .map((s) => path.normalize(s))
    .sort()
  assert.deepEqual((await cleanWorkspace(base, true, now)).sort(), expected)
  assert.deepEqual((await cleanWorkspace(base, false, now)).sort(), expected)
  assert.deepEqual(await cleanWorkspace(base, false, now), [])
  assert.equal(await readFile(path.join(relay, 'user.json'), 'utf8'), 'keep')
})
