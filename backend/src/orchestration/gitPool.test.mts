import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { required } from '../required.mts'
import { baselineManifest, captureBaseline } from './workspace/baseline.mts'
import { privateGit } from './workspace/gitSandbox.mts'
import { scanManifest } from './workspace/manifest.mts'
import { createMemberWorkspace } from './workspace/materialize.mts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-shadow-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const project = path.join(root, 'project')
  const store = path.join(root, 'store')
  const workspaces = path.join(root, 'members')
  for (const dir of [project, store, workspaces]) await mkdir(dir)
  const command = privateGit('git')
  const git = async (cwd: string, ...args: string[]) => (await command(cwd, args)).toString().trim()
  const put = async (file: string, data: string | Buffer) => {
    const dest = path.join(project, file)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, data)
  }
  async function snapshot(...excluded: string[]) {
    const protectedPaths = excluded.map((file) => path.join(project, file))
    const receipt = required(await captureBaseline(project, store, { protectedPaths }), 'snapshot')
    const baseline = await baselineManifest(store, receipt)
    const hub = path.join(store, receipt.id, 'git-hub')
    return {
      hub,
      pool: required(baseline.gitPool, 'git pool'),
      create: (git?: string | null) => createMemberWorkspace({ project, store, workspaces, receipt, git }),
    }
  }
  return { project, store, workspaces, git, put, snapshot }
}

async function init(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  try {
    await f.git(f.project, 'init', '--quiet', '--template=', '--initial-branch=main')
    return true
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err
    t.skip('Git unavailable')
    return false
  }
}

test('shadow Git exposes only authorized objects, including in an exhaustive object listing', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  const { project, git, put, snapshot } = f
  const host = (...args: string[]) => git(project, ...args)
  await put('old.js', 'historical and deleted')
  await put('.env', 'sensitive')
  await put('one/notes.md', 'only the first authorization')
  await put('two/notes.md', 'only the second authorization')
  await host('add', '-A')
  await host('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'host')
  const historical = await host('rev-parse', 'HEAD', 'HEAD:old.js', 'HEAD:.env')
  const first = await host('rev-parse', 'HEAD:one/notes.md')
  const second = await host('rev-parse', 'HEAD:two/notes.md')
  await rm(path.join(project, 'old.js'))
  await host('remote', 'add', 'origin', 'https://invalid.example/private')
  const [a, b] = [await snapshot('two'), await snapshot('one')]
  assert.notEqual(a.hub, b.hub)
  for (const [scope, visible, absent] of [
    [a, first, second],
    [b, second, first],
  ] as const) {
    const member = await scope.create()
    const local = (...args: string[]) => git(member.root, ...args)
    assert.equal(member.baseCommit, scope.pool.commit)
    assert.equal(await local('rev-parse', 'HEAD^{tree}'), scope.pool.tree)
    assert.equal(await local('rev-list', '--count', '--all'), '1')
    assert.equal(await local('remote'), '')
    assert.equal(await local('config', '--local', '--get', 'protocol.allow'), 'never')
    assert.equal(await local('config', '--local', '--get', 'credential.helper'), '')
    assert.equal(await local('fsck', '--full', '--strict'), '')
    const ids = (await local('cat-file', '--batch-all-objects', '--batch-check=%(objectname)')).split(/\s+/)
    assert.ok(ids.includes(visible))
    for (const id of [absent, ...historical.split(/\s+/)]) assert.ok(!ids.includes(id))
    for (const rel of ['commondir', 'objects/info/alternates', 'logs', 'hooks'])
      await assert.rejects(lstat(path.join(member.root, '.git', rel)), { code: 'ENOENT' })
  }
})

test('shadow Git handles prefix sorting, duplicate trees, binary blobs and independent pack copies', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  const { git, put, snapshot } = f
  await put('src.js', 'a')
  await put('src0', 'b')
  await put('src/歌词.txt', 'abc\r\n')
  await put('copy/歌词.txt', 'abc\r\n')
  await put('.gitattributes', '*.txt text eol=lf\n')
  const binary = randomBytes(777777)
  await put('large.bin', binary)
  const { create, pool, hub } = await snapshot()
  const [a, b] = await Promise.all([create(), create()])
  const pack = (root: string) => path.join(root, '.git', 'objects', 'pack', `pack-${pool.pack}.pack`)
  for (const file of [pack(a.root), pack(b.root), path.join(hub, 'base.pack')])
    assert.equal((await lstat(file)).nlink, 1)
  await writeFile(pack(a.root), 'changed by first member')
  await writeFile(path.join(a.root, 'large.bin'), 'member edit')
  assert.deepEqual(await readFile(path.join(b.root, 'large.bin')), binary)
  assert.equal(await git(b.root, 'status', '--porcelain'), '')
  assert.equal(await git(b.root, 'fsck', '--full', '--strict'), '')
  assert.equal(await git((await create()).root, 'fsck', '--full', '--strict'), '')
})

test('a missing Git executable falls back to the authenticated raw files even for a Git source', async (t) => {
  const { put, snapshot } = await fixture(t)
  await put('.git', 'gitdir: never-follow')
  await put('main.js', 'working bytes')
  const { create } = await snapshot()
  const { mode, root } = await create(null)
  assert.equal(mode, 'manifest')
  assert.deepEqual(await readdir(root), ['main.js'])
  assert.equal(await readFile(path.join(root, 'main.js'), 'utf8'), 'working bytes')
})

test('bounded verification preserves exact bytes and ordering across batches and nested directories', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  await f.put('file', '')
  await f.put('nested/.gitattributes', '*.txt text eol=lf\n')
  for (let i = 0; i < 35; i++) await f.put(`nested/${i}.txt`, `part ${i}\r\n`)
  const { create } = await f.snapshot()
  await f.put('nested/0.txt', 'later edit')
  const member = await create()
  const serial = await scanManifest(member.root)
  const parallel = await scanManifest(member.root, { parallelRead: true })
  assert.equal(parallel.baselineHash, member.baselineHash)
  assert.deepEqual(parallel, serial)
  assert.deepEqual(Object.keys(parallel.files), Object.keys(serial.files))
  assert.equal(await readFile(path.join(member.root, 'nested/0.txt'), 'utf8'), 'part 0\r\n')
  assert.equal(await f.git(member.root, 'status', '--porcelain'), '')
})

test('a hardlinked or corrupt Git pool cannot publish a member workspace', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  await f.put('app.txt', 'hello')
  const { hub, create } = await f.snapshot()
  const extra = path.join(f.store, 'other-link')
  const pack = path.join(hub, 'base.pack')
  await link(pack, extra)
  await assert.rejects(create(), { code: 'BASELINE_CORRUPT' })
  await rm(extra)
  for (const file of [path.join(hub, 'base.idx'), pack]) {
    const original = await readFile(file)
    await writeFile(file, Buffer.alloc(original.length))
    await assert.rejects(create(), { code: 'BASELINE_CORRUPT' })
    await writeFile(file, original)
  }
  assert.deepEqual(await readdir(f.workspaces), [])
})
