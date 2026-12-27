import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { required } from '../required.mts'
import { baselineBytes, baselineManifest, captureBaseline, loadBaseline } from './workspace/baseline.mts'
import { readRecord, stageRecord, journalIds } from './workspace/journal.mts'
import { privateGit } from './workspace/gitSandbox.mts'
import { scanManifest, sha256 } from './workspace/manifest.mts'
import { scanWorkspace } from './workspace/nativePool.mts'
import { collectChanges, restoreCheckpoint, saveCheckpoint } from './workspace/checkpoint.mts'
import { nativeFiles, pinPoolBuild, verifyPoolBuild } from './workspace/nativeBinding.mts'
import { createMemberWorkspace, materialize } from './workspace/materialize.mts'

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
      receipt,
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

test('small mixed trees keep Git byte order and identical authenticated contents after reopening', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  for (const key of [
    '2',
    '10',
    'a',
    'src-',
    'src.js',
    'src0',
    'src/x',
    'src/x.txt',
    'src/z/z',
    'src/z.z',
    'src/z0',
    'src/二',
    'src/🐈',
    'copy/z',
    '__proto__',
    'constructor',
    '树/叶',
  ]) {
    await f.put(key, key.endsWith('/z') ? 'duplicate\n' : key)
  }
  await f.put('组'.repeat(85), '255 UTF-8 bytes')
  await f.put('.env', 'unapproved')
  await f.put('skip', 'unapproved')
  const { receipt, create, pool } = await f.snapshot('skip')
  const reference = await scanManifest(f.project, { protectedPaths: [path.join(f.project, 'skip')] })
  const reread = await baselineManifest(f.store, structuredClone(receipt))
  assert.equal(receipt.baselineHash, reference.baselineHash)
  assert.deepEqual(Object.entries(reread.files), Object.entries(reference.files))
  assert.deepEqual(reread.excluded, reference.excluded)
  const cold = await create()
  const { project, store, workspaces } = f
  const fresh = await createMemberWorkspace({ project, store, workspaces, receipt: structuredClone(receipt) })
  for (const { root } of [cold, fresh]) {
    assert.equal(await f.git(root, 'write-tree'), pool.tree)
    assert.equal(await f.git(root, 'fsck', '--full', '--strict'), '')
    assert.equal(await f.git(root, 'status', '--porcelain'), '')
    const actual = await scanManifest(root)
    assert.deepEqual(Object.entries(actual.files), Object.entries(reference.files))
  }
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

test('compact snapshots read exact bytes without loose files, including ordinary checkpoints and no Git', async (t) => {
  const f = await fixture(t)
  await f.put('.git', 'gitdir: never dereference')
  await f.put('empty', '')
  await f.put('a/x', 'one')
  await f.put('b/y', 'one')
  await f.put('a/buffer', Buffer.from([0, 255, 13, 10, 0]))
  await f.put('.env', 'excluded')
  await f.put('private/file', 'stay out')
  const { hub, create, receipt } = await f.snapshot('private')
  const base = await loadBaseline(f.store, receipt)
  const root = path.dirname(hub)
  assert.deepEqual((await readdir(root)).sort(), ['git-hub', 'manifest.json'])
  assert.deepEqual((await readdir(hub)).sort(), ['base.idx', 'base.pack'])
  assert.equal(base.gitPool?.storage, 'compact-v1')
  assert.equal(Object.keys(required(base.gitPool?.blobs, 'blob spans')).length, 3)
  for (const file of Object.keys(base.files))
    assert.deepEqual(await baselineBytes(f.store, base, file), await readFile(path.join(f.project, file)))
  for (const file of ['private/file', '.env', '.git', '../empty', 'constructor'])
    await assert.rejects(baselineBytes(f.store, base, file), { code: 'BASELINE_CORRUPT' })
  const member = await create(null)
  assert.equal(member.mode, 'manifest')
  const child = required(await captureBaseline(member.root, f.store, { parentId: base.id }), 'child')
  const saved = await loadBaseline(f.store, child)
  assert.equal(saved.gitPool, undefined)
  assert.equal((await readdir(path.join(f.store, child.id, 'objects'))).length, 3)
  assert.deepEqual(await baselineBytes(f.store, saved, 'a/x'), Buffer.from('one'))
})

test('compact baseline rejects damaged indexes, links, inconsistent spans and substituted pack bytes', async (t) => {
  const f = await fixture(t)
  await f.put('.git', 'gitdir: never follow')
  await f.put('ok', 'real')
  await f.put('other', 'fake')
  const { hub, pool, receipt, create } = await f.snapshot()
  const base = await loadBaseline(f.store, receipt)
  const pack = path.join(hub, 'base.pack')
  const index = path.join(hub, 'base.idx')
  const extra = path.join(f.store, 'extra-link')
  for (const file of [pack, index]) {
    await link(file, extra)
    await assert.rejects(loadBaseline(f.store, receipt), { code: 'BASELINE_CORRUPT' })
    if (file === pack) {
      await assert.rejects(baselineBytes(f.store, base, 'ok'), { code: 'BASELINE_CORRUPT' })
      await assert.rejects(create(null), { code: 'BASELINE_CORRUPT' })
    }
    await rm(extra)
    const original = await readFile(file)
    await writeFile(file, Buffer.alloc(original.length, 0xff))
    await assert.rejects(loadBaseline(f.store, receipt), { code: 'BASELINE_CORRUPT' })
    if (file === pack) await assert.rejects(baselineBytes(f.store, base, 'ok'), { code: 'BASELINE_CORRUPT' })
    await writeFile(file, original)
  }
  const key = base.files.ok.sha256
  const spans = required(pool.blobs, 'table')
  const spansToReject: [number, number][] = [
    [-1, 12],
    [12, 0],
    [10000, 100000],
    [13, NaN],
    [spans[key][0], spans[key][1] + 1],
    [spans[key][0], spans[key][1] - 1],
    spans[base.files.other.sha256],
  ]
  for (const span of spansToReject) {
    const gitPool = { ...pool, blobs: { ...spans, [key]: span } }
    await assert.rejects(baselineBytes(f.store, { ...base, gitPool }, 'ok'), { code: 'BASELINE_CORRUPT' })
  }
  assert.deepEqual(await readdir(f.workspaces), [])
  await loadBaseline(f.store, receipt)
})

test('compact snapshots retry a concurrent edit and abort without publishing an incomplete pool', async (t) => {
  const f = await fixture(t)
  await f.put('.git', 'gitdir: forbidden')
  await f.put('x', 'old')
  const receipt = required(
    await captureBaseline(f.project, f.store, {
      onProgress: ({ attempt }) => attempt === 1 && f.put('x', 'new'),
    }),
    'retry'
  )
  assert.deepEqual(
    await baselineBytes(f.store, await loadBaseline(f.store, receipt), 'x'),
    Buffer.from('new')
  )
  await assert.rejects(
    captureBaseline(f.project, f.store, {
      onProgress: ({ attempt }) => f.put('x', String(attempt)),
    }),
    { code: 'WORKSPACE_CHANGED' }
  )
  const controller = new AbortController()
  await assert.rejects(
    captureBaseline(f.project, f.store, {
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }),
    { name: 'AbortError' }
  )
  assert.deepEqual(await readdir(f.store), [receipt.id])
})

test('pre-compact receipts continue checking loose objects even when a Git pool exists', async (t) => {
  const f = await fixture(t)
  await f.put('.git', 'gitdir: never dereference')
  await f.put('x', 'original')
  const { hub, receipt } = await f.snapshot()
  const dir = path.dirname(hub)
  const manifest = path.join(dir, 'manifest.json')
  const earlier = JSON.parse(await readFile(manifest, 'utf8'))
  delete earlier.gitPool.storage
  const raw = JSON.stringify(earlier)
  await writeFile(manifest, raw)
  await mkdir(path.join(dir, 'objects'))
  const file = path.join(dir, 'objects', sha256('original'))
  await writeFile(file, 'original')
  const old = { ...receipt, manifestHash: sha256(raw) }
  const baseline = await loadBaseline(f.store, old)
  assert.deepEqual(await baselineBytes(f.store, baseline, 'x'), Buffer.from('original'))
  await writeFile(file, 'forgery!')
  await assert.rejects(loadBaseline(f.store, old), { code: 'BASELINE_CORRUPT' })
  await assert.rejects(baselineBytes(f.store, baseline, 'x'), { code: 'BASELINE_CORRUPT' })
})

test('compact snapshots stream large packs and verify independent ranges across the cache boundary', async (t) => {
  const f = await fixture(t)
  await f.put('.git', 'gitdir: never follow')
  const buffer = randomBytes(17 * 1024 * 1024)
  await f.put('big.bin', buffer)
  await f.put('tail', 'end')
  const { receipt, hub } = await f.snapshot()
  assert.ok((await lstat(path.join(hub, 'base.pack'))).size > 16 * 1024 * 1024)
  const base = await loadBaseline(f.store, receipt)
  assert.deepEqual(await baselineBytes(f.store, base, 'big.bin'), buffer)
  assert.deepEqual(await baselineBytes(f.store, base, 'tail'), Buffer.from('end'))
})

test('host private paths, ignored outputs and the active application data folder are enforced by the same plan', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  await f.put('app.js', 'original')
  await f.put('dist/output.js', 'explicit')
  await f.put('build/output.js', 'hidden')
  await f.put('private/state.db', 'private')
  await f.put('private-note', 'readable')
  await f.put('secret.pem', 'secret')
  await f.put('dependency/node_modules/z/file', 'ignored')
  await f.put('orchestration.sqlite', 'application state')
  const pathOptions = {
    protectedPaths: [
      path.join(f.store, 'session.db'),
      path.join(f.project, 'private'),
      path.join(f.project, 'orchestration.sqlite'),
    ],
    includeOutputs: ['dist'],
  }
  const raw = await scanManifest(f.project, pathOptions)
  const receipt = required(await captureBaseline(f.project, f.store, pathOptions), 'test receipt')
  const captured = await loadBaseline(f.store, receipt)
  assert.deepEqual(captured.policy, raw.policy)
  assert.deepEqual(captured.excluded, raw.excluded)
  assert.equal(captured.baselineHash, raw.baselineHash)
  assert.deepEqual(Object.keys(captured.files), ['app.js', 'dist/output.js', 'private-note'])
  const member = await createMemberWorkspace({ ...f, receipt, git: 'git' })
  assert.equal(await f.git(member.root, 'fsck', '--full', '--strict'), '')
  assert.deepEqual((await f.git(member.root, 'ls-files')).split('\n'), [
    'app.js',
    'dist/output.js',
    'private-note',
  ])
  await assert.rejects(captureBaseline(f.project, f.store, { includeOutputs: ['.env'] }), {
    code: 'INVALID_POLICY',
  })
  await assert.rejects(captureBaseline(f.project, f.store, { protectedPaths: [f.project] }), {
    code: 'INVALID_ROOT',
  })
})

test('an in-memory receipt still authenticates the manifest and a serialized receipt restores the same tree', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  await f.put('main.txt', 'source')
  const { hub, receipt, create } = await f.snapshot()
  const manifest = path.join(hub, '..', 'manifest.json')
  const original = await readFile(manifest)
  await writeFile(manifest, Buffer.alloc(original.length))
  await assert.rejects(create(), { code: 'BASELINE_CORRUPT' })
  await writeFile(manifest, original)
  const restored = await createMemberWorkspace({
    ...f,
    receipt: JSON.parse(JSON.stringify(receipt)),
    git: 'git',
  })
  assert.equal(restored.baselineHash, receipt.baselineHash)
  assert.equal(await readFile(path.join(restored.root, 'main.txt'), 'utf8'), 'source')
  assert.equal(await f.git(restored.root, 'status', '--porcelain'), '')
})

test('the small-file path preserves prefix sorting, gitlinks as data, duplicate objects and non-ASCII paths', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  const names = [
    'a.a',
    'a/a',
    'a0',
    'other/a',
    '总表/清单 1.md',
    'src/味道-🐱.js',
    'constructor',
    '__proto__',
    'empty',
    'edge.bin',
    'larger.bin',
  ]
  const edge = randomBytes(65536)
  for (const name of names)
    await f.put(
      name,
      name === 'edge.bin'
        ? edge
        : name === 'larger.bin'
          ? randomBytes(1025)
          : name.endsWith('/a')
            ? 'same text'
            : name === 'empty'
              ? ''
              : `${name}\r\n`
    )
  await f.put('src/.git', 'gitdir: outside')
  await f.put('key.pem', 'excluded')
  const original = await scanManifest(f.project)
  const { receipt, create } = await f.snapshot()
  assert.equal(receipt.baselineHash, original.baselineHash)
  const { root } = await create()
  assert.equal(await f.git(root, 'fsck', '--full', '--strict'), '')
  for (const name of names)
    assert.deepEqual(await readFile(path.join(root, name)), await readFile(path.join(f.project, name)))
  assert.equal(await f.git(root, 'status', '--porcelain'), '')
  await assert.rejects(lstat(path.join(root, 'src/.git')), { code: 'ENOENT' })
})

test('multiple links never enter a compact pool or private Git history', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  await f.put('normal', 'include')
  await f.put('linked', 'must be excluded')
  await link(path.join(f.project, 'linked'), path.join(f.store, 'outside'))
  const { receipt, create } = await f.snapshot()
  const checked = await loadBaseline(f.store, receipt)
  assert.deepEqual(Object.keys(checked.files), ['normal'])
  assert.ok(checked.excluded.some((x) => x.path === 'linked' && x.reason === 'hardlink'))
  const member = await create()
  assert.equal(await f.git(member.root, 'ls-files'), 'normal')
  assert.equal(await f.git(member.root, 'fsck', '--full', '--strict'), '')
})

test('capture refuses to publish or remove a substituted staging directory', async (t) => {
  const f = await fixture(t)
  await f.put('a.txt', 'first')
  await f.put('b.txt', 'second')
  let sentinel = ''
  await assert.rejects(
    captureBaseline(f.project, f.store, {
      onProgress: async () => {
        const name = required(
          (await readdir(f.store)).find((entry) => entry.startsWith('.capture-')),
          'capture stage'
        )
        const root = path.join(f.store, name)
        await rename(root, path.join(f.store, 'displaced'))
        await mkdir(root)
        sentinel = path.join(root, 'keep.txt')
        await writeFile(sentinel, 'keep')
      },
    }),
    { code: 'WORKSPACE_REPLACED' }
  )
  assert.equal(await readFile(sentinel, 'utf8'), 'keep')
  assert.deepEqual(await readdir(path.dirname(sentinel)), ['keep.txt'])
})

test('preview cleanup preserves a replacement even under the same parent', async (t) => {
  const f = await fixture(t)
  await f.put('readme', 'read')
  const receipt = required(await captureBaseline(f.project, f.store), 'receipt')
  const preview = await materialize({ ...f, receipt, git: null }, null, true)
  await rename(preview.cwd, path.join(f.workspaces, 'displaced'))
  await mkdir(preview.cwd)
  const sentinel = path.join(preview.cwd, 'keep.txt')
  await writeFile(sentinel, 'keep')
  await preview.dispose()
  assert.equal(await readFile(sentinel, 'utf8'), 'keep')
})

test('native build receipts reject changed sources, changed binaries and shared executables', async (t) => {
  const { store } = await fixture(t)
  const binary = path.join(store, nativeFiles[0])
  const metadata = path.join(store, nativeFiles[1])
  const source = path.join(store, 'source.cc')
  await writeFile(source, 'original')
  await writeFile(binary, 'fixture only')
  await writeFile(
    metadata,
    JSON.stringify({
      version: 1,
      platform: process.platform,
      arch: process.arch,
      source: sha256(Buffer.from('original')),
      binary: sha256(Buffer.from('fixture only')),
    })
  )
  assert.equal(verifyPoolBuild(store, source), binary)
  const pinned = pinPoolBuild(store, source)
  pinned.assertCurrent()
  await writeFile(source, 'changed')
  assert.throws(() => verifyPoolBuild(store, source), /摘要/)
  await writeFile(binary, 'changed')
  assert.throws(() => verifyPoolBuild(store), /摘要/)
  const original = await readFile(metadata, 'utf8')
  await writeFile(
    metadata,
    JSON.stringify({ ...JSON.parse(original), binary: sha256(Buffer.from('changed')) })
  )
  assert.equal(verifyPoolBuild(store), binary)
  assert.throws(() => pinned.assertCurrent(), /已更换/)
  await writeFile(metadata, original)
  await writeFile(binary, 'fixture only')
  await link(binary, path.join(store, 'duplicate'))
  assert.throws(() => verifyPoolBuild(store), /路径无效/)
})

test('recovery refuses a shared journal file and does not change another member', async (t) => {
  const f = await fixture(t)
  await f.put('readme.txt', 'ok')
  const receipt = required(await captureBaseline(f.project, f.store), 'baseline')
  const first = await createMemberWorkspace({ ...f, receipt, git: null, memberId: 'first' })
  const other = await createMemberWorkspace({ ...f, receipt, git: null, memberId: 'other' })
  const record = path.join(f.store, 'members', first.id, '0', 'record.json')
  await link(record, path.join(f.store, 'alias'))
  await assert.rejects(readRecord(f.store, first.id), { code: 'JOURNAL_CORRUPT' })
  assert.equal((await readRecord(f.store, other.id)).memberId, 'other')
})

test('unpublished journals remain private and reject tampering, cancellation and a different checkout', async (t) => {
  const { store } = await fixture(t)
  const record = { id: 'w-B9g3kT', folder: 'w-B9g3kT', revision: 0, memberId: 'one' }
  const first = await stageRecord(store, record)
  assert.deepEqual(await journalIds(store), [])
  await assert.rejects(first.commit({ ...record, folder: 'w-Wwq842' }), { code: 'JOURNAL_CORRUPT' })
  const folder = required(
    (await readdir(store)).find((n) => n.startsWith('.pending-')),
    'private pending'
  )
  await assert.rejects(
    first.commit(record, async () => {
      await writeFile(path.join(store, folder, 'record.json'), '{}')
    }),
    { code: 'JOURNAL_CORRUPT' }
  )
  await first.discard()
  const ac = new AbortController()
  const cancelled = await stageRecord(store, record, ac.signal)
  ac.abort()
  await assert.rejects(cancelled.commit(record), { name: 'AbortError' })
  await cancelled.discard()
  assert.deepEqual(await journalIds(store), [])
  assert.deepEqual(await readdir(store), ['members'])
  const ok = await stageRecord(store, record)
  await ok.commit(record)
  await assert.rejects(ok.commit(record), { code: 'JOURNAL_CORRUPT' })
  assert.deepEqual(await readRecord(store, record.id), record)
  await ok.discard()
})

test('host read-only scans agree with the reference across exclusions, unusual keys and link fallback', async (t) => {
  const f = await fixture(t)
  const { project, store, put } = f
  for (let n = 0; n < 160; n++) await put(`测试/${n}.ts`, n % 2 ? String(n) : '')
  for (const name of ['__proto__', 'constructor', '1', '11', '2', 'a.b', '源文件']) await put(name, name)
  await put('vault/info', 'private')
  await put('dist/product', 'compiled')
  await put('.env', 'excluded')
  const policy = { protectedPaths: [path.join(project, 'vault')] }
  async function compare(includeOutputs: string[] = []) {
    const options = { ...policy, includeOutputs }
    const got = await scanWorkspace(project, options)
    assert.deepEqual(got, await scanManifest(project, options))
    assert.ok(Object.hasOwn(got.files, '__proto__'))
    assert.equal(Object.getPrototypeOf(got.files), null)
    assert.equal(Object.hasOwn(got.files, 'vault/info'), false)
    assert.equal(Object.hasOwn(got.files, 'dist/product'), includeOutputs.length > 0)
    assert.deepEqual(await readdir(store), [])
    return got
  }
  await compare()
  if (!(await init(t, f))) return
  await compare(['dist'])
  const external = path.join(store, 'third-party.txt')
  await writeFile(external, 'must not be copied')
  await link(external, path.join(project, 'linked.txt'))
  const linked = await scanWorkspace(project, policy)
  assert.deepEqual(linked, await scanManifest(project, policy))
  assert.ok(linked.excluded.some((e) => e.reason === 'hardlink' && e.path === 'linked.txt'))
  await assert.rejects(scanWorkspace(project, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  await assert.rejects(scanWorkspace(project, { includeOutputs: ['.git'] }), { code: 'INVALID_POLICY' })
})

test('a compact checkpoint is built from authorized bytes only and restores an independent history', async (t) => {
  const f = await fixture(t)
  if (!(await init(t, f))) return
  const { project, store, workspaces, git, put, snapshot } = f
  await put('app.ts', 'before')
  await put('vault/secret-data', 'never')
  const a = await snapshot('vault')
  const w = await a.create()
  const opts = { project, store, workspaces, id: w.id, revision: w.revision }
  await writeFile(path.join(w.root, 'app.ts'), 'draft 1')
  await mkdir(path.join(w.root, 'vault'))
  await writeFile(path.join(w.root, 'vault', 'local'), 'private edit')
  await writeFile(path.join(w.root, '.env'), 'worker-private')
  const hidden = await git(w.root, 'hash-object', '-w', '.env')
  const old = await git(w.root, 'rev-parse', 'HEAD:app.ts')
  const changes = await collectChanges(opts)
  assert.deepEqual(
    changes.changes.map((x) => x.path),
    ['app.ts']
  )
  const saved = await saveCheckpoint(opts)
  assert.deepEqual(saved.changes, changes.changes)
  const record = required(await readRecord(store, w.id), 'record')
  const base = await loadBaseline(store, record.checkpoint)
  assert.equal(base.parentId, a.receipt.id)
  assert.equal(base.gitPool?.storage, 'compact-v1')
  assert.equal((await baselineBytes(store, base, 'app.ts')).toString(), 'draft 1')
  assert.deepEqual(Object.keys(base.files), ['app.ts'])
  const pack = path.join(store, base.id, 'git-hub', 'base.pack')
  assert.equal((await lstat(pack)).nlink, 1)
  assert.notEqual(base.gitPool?.pack, a.pool.pack)
  await assert.rejects(lstat(path.join(store, base.id, 'objects')), { code: 'ENOENT' })
  await writeFile(path.join(w.root, 'app.ts'), 'later draft')
  const restored = await restoreCheckpoint({ ...opts, revision: saved.workspace.revision })
  assert.equal(await readFile(path.join(w.root, 'app.ts'), 'utf8'), 'later draft')
  assert.equal(await readFile(path.join(restored.root, 'app.ts'), 'utf8'), 'draft 1')
  assert.equal(await git(restored.root, 'status', '--porcelain'), '')
  assert.equal(await git(restored.root, 'rev-list', '--count', '--all'), '1')
  const all = await git(restored.root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
  for (const id of [hidden, old, a.pool.commit]) assert.ok(!all.split(/\s+/).includes(id))
  assert.deepEqual((await collectChanges({ ...opts, revision: restored.revision })).sinceCheckpoint, [])
  await writeFile(pack, 'damaged checkpoint')
  await assert.rejects(restoreCheckpoint({ ...opts, revision: restored.revision }), {
    code: 'BASELINE_CORRUPT',
  })
  assert.equal(await readFile(path.join(project, 'app.ts'), 'utf8'), 'before')
})
