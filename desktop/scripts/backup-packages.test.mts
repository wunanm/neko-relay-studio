import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { backupPackages } from './backup-packages.mjs'

const version = '6.0.1'
const name = `Neko-Relay-Studio-${version}-win-x64.exe`
const bytes = Buffer.from('release A')
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const cache = (root: string) => path.join(root, 'UserData', 'maintenance', 'packages')
const setup = (root: string, data = bytes) => path.join(cache(root), sha(data), name)
const sidecar = (root: string) => `${setup(root)}.update.json`
const inventory = (root: string) => path.join(root, 'UserData-sha256.json')

async function fixture(t: import('node:test').TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), 'neko-backup-packages-'))
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }))
  await mkdir(path.dirname(cache(base)), { recursive: true })
  async function snapshot(label: string) {
    const root = path.join(base, 'Backups', `before-v6.0.2-${label}`)
    await mkdir(path.dirname(cache(root)), { recursive: true })
    return root
  }
  return { base, old: await snapshot('old'), next: await snapshot('new'), third: await snapshot('third') }
}

async function seed(root: string, data = bytes, signature = 'mock') {
  const file = setup(root, data)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, data)
  const payload = JSON.stringify({
    product: 'neko-relay-studio',
    platform: 'win32-x64',
    version,
    name,
    size: data.length,
    sha256: sha(data),
  })
  await writeFile(`${file}.update.json`, JSON.stringify({ payload, signature }))
}

async function record(root: string) {
  const folder = path.join(root, 'UserData')
  const entries = []
  for (const item of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue
    const file = path.join(item.parentPath, item.name)
    entries.push({ name: path.relative(folder, file), sha256: sha(await readFile(file)) })
  }
  await writeFile(inventory(root), JSON.stringify(entries))
}

async function identity(file: string) {
  const { dev, ino } = await stat(file, { bigint: true })
  return `${dev}:${ino}`
}

function counts(
  { linked, copied, savedBytes }: { linked: number; copied: number; savedBytes: number },
  links: number,
  copies: number
) {
  assert.deepEqual(
    { linked, copied, savedBytes },
    { linked: links, copied: copies, savedBytes: links * bytes.length }
  )
}

test('three upgrades share one installer only across verified snapshots, never with the live cache', async (t) => {
  const { base, old, next, third } = await fixture(t)
  await seed(base)
  const note = (root: string) => path.join(cache(root), 'download-temp', 'notes.txt')
  await mkdir(path.dirname(note(base)))
  await writeFile(note(base), 'preserve')
  counts(await backupPackages(base, old), 0, 1)
  await record(old)
  counts(await backupPackages(base, next), 1, 0)
  await record(next)
  counts(await backupPackages(base, third), 1, 0)
  const original = await identity(setup(old))
  assert.notEqual(original, await identity(setup(base)))
  assert.equal(original, await identity(setup(next)))
  assert.equal(original, await identity(setup(third)))
  for (const file of [sidecar, note]) {
    const ids = new Set()
    for (const root of [base, old, next, third]) {
      assert.deepEqual(await readFile(file(root)), await readFile(file(base)))
      ids.add(await identity(file(root)))
    }
    assert.equal(ids.size, 4)
  }
  await writeFile(setup(base), 'rewritten')
  await unlink(setup(old))
  assert.deepEqual(await readFile(setup(next)), bytes)
  assert.deepEqual(await readFile(setup(third)), bytes)
})

test('the same version and filename with different content needs a new physical copy', async (t) => {
  const { base, old, next } = await fixture(t)
  await seed(base)
  await backupPackages(base, old)
  await record(old)
  const rebuilt = Buffer.from('release B')
  await seed(base, rebuilt)
  counts(await backupPackages(base, next), 1, 1)
  assert.deepEqual(await readFile(setup(next, rebuilt)), rebuilt)
  assert.notEqual(await identity(setup(next, rebuilt)), await identity(setup(base, rebuilt)))
})

for (const reason of [
  'no inventory',
  'unlisted sidecar',
  'damaged history',
  'changed sidecar',
  'changed source',
]) {
  test(`fall back to a separate copy when reuse is unsafe: ${reason}`, async (t) => {
    const { base, old, next } = await fixture(t)
    await seed(base)
    await seed(old, bytes, reason === 'changed sidecar' ? 'other' : 'mock')
    if (reason !== 'no inventory') await record(old)
    if (reason === 'unlisted sidecar') {
      const rows = JSON.parse(await readFile(inventory(old), 'utf8'))
      await writeFile(
        inventory(old),
        JSON.stringify(rows.filter((row: { name: string }) => row.name.endsWith('.exe')))
      )
    }
    if (reason === 'damaged history') await writeFile(setup(old), 'release X')
    if (reason === 'changed source') await writeFile(setup(base), 'release Y')
    const before = await readFile(setup(old))
    counts(await backupPackages(base, next), 0, 1)
    assert.deepEqual(await readFile(setup(next)), await readFile(setup(base)))
    assert.deepEqual(await readFile(sidecar(next)), await readFile(sidecar(base)))
    assert.deepEqual(await readFile(setup(old)), before)
    assert.notEqual(await identity(setup(next)), await identity(setup(old)))
    assert.notEqual(await identity(setup(next)), await identity(setup(base)))
  })
}

test('an empty profile requires no installer backup', async (t) => {
  const { base, next } = await fixture(t)
  counts(await backupPackages(base, next), 0, 0)
})

test('a directory junction or a lookalike destination cannot redirect a backup', async (t) => {
  const { base, next } = await fixture(t)
  await seed(base)
  const outside = path.join(base, 'elsewhere', path.basename(next))
  await mkdir(outside, { recursive: true })
  await assert.rejects(backupPackages(base, outside))
  await symlink(outside, cache(next), 'junction')
  await assert.rejects(backupPackages(base, next))
  assert.deepEqual(await readdir(outside), [])
})

test('source junctions cannot add files from outside the package cache', async (t) => {
  const { base, next } = await fixture(t)
  const outside = path.join(base, 'elsewhere')
  await seed(outside)
  await mkdir(cache(base))
  await symlink(path.dirname(setup(outside)), path.dirname(setup(base)), 'junction')
  await assert.rejects(backupPackages(base, next))
  assert.deepEqual(await readFile(setup(outside)), bytes)
})

test('compaction verifies the snapshot and counts physical savings only once', async (t) => {
  const { base, old, next } = await fixture(t)
  for (const root of [old, next]) {
    await seed(root)
    await record(root)
  }
  const compact = () => backupPackages(base, next, { compact: true })
  const original = await identity(setup(old))
  const index = await readFile(inventory(next))
  assert.notEqual(await identity(setup(next)), original)
  assert.equal((await compact()).savedBytes, bytes.length)
  assert.equal(await identity(setup(next)), original)
  assert.equal((await compact()).savedBytes, 0)
  assert.equal(await identity(setup(next)), original)
  assert.notEqual(await identity(sidecar(next)), await identity(sidecar(old)))
  assert.deepEqual(await readFile(inventory(next)), index)
})

test('compaction cannot replace a changed snapshot with bytes from a different backup', async (t) => {
  const { base, old, next } = await fixture(t)
  for (const root of [old, next]) {
    await seed(root)
    await record(root)
  }
  await writeFile(setup(next), 'release X')
  await assert.rejects(backupPackages(base, next, { compact: true }))
  assert.equal(await readFile(setup(next), 'utf8'), 'release X')
  assert.deepEqual(await readFile(setup(old)), bytes)
})
