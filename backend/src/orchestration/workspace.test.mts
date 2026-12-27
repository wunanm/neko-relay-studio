import { required } from '../required.mts'
import { errorInfo } from '../errorInfo.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { captureBaseline, loadBaseline } from './workspace/baseline.mts'
import { diffManifest, scanManifest, sha256 } from './workspace/manifest.mts'
import { limits } from './workspace/policy.mts'
import { createMemberWorkspace, workspacePolicy } from './workspace/materialize.mts'

async function setup(t: import('node:test').TestContext) {
  const parent = await mkdtemp(path.join(tmpdir(), 'neko-b0-'))
  t.after(() => rm(parent, { recursive: true, force: true, maxRetries: 4 }))
  const root = path.join(parent, 'project'),
    store = path.join(parent, 'private')
  await mkdir(root)
  await mkdir(store)
  const file = (name: string) => path.join(root, name)

  const put = async (name: string, data: string | Buffer = 'fixture') => {
    await mkdir(path.dirname(file(name)), { recursive: true })
    await writeFile(file(name), data)
  }
  return {
    root,
    store,
    file,
    put,
    capture: async (opts?: Parameters<typeof captureBaseline>[2]) =>
      required(await captureBaseline(root, store, opts), 'captureBaseline'),
  }
}

test('B0 / ordinary project preserves raw bytes, deduplicates, survives source deletion and reload', async (t) => {
  const { root, store, put, capture } = await setup(t)
  const binary = Buffer.from([0, 255, 128, 10])
  await put('音乐/封面.bin', binary)
  await put('copy.bin', binary)
  await put('index.html', 'a\r\n')
  await put('.gitattributes', '*.html text eol=lf\n')
  const receipt = await capture()
  assert.ok(!(await readdir(root)).includes('.git'))
  await rm(root, { recursive: true })
  const b = await loadBaseline(store, JSON.parse(JSON.stringify(receipt)))
  assert.equal(b.count, 4)
  assert.equal(b.files['音乐/封面.bin'].sha256, sha256(binary))
  const objects = path.join(store, b.id, 'objects')
  assert.equal((await readdir(objects)).length, 3)
  assert.deepEqual(await readFile(path.join(objects, b.files['index.html'].sha256)), Buffer.from('a\r\n'))
})

test('B0 / content identity ignores mtime, creation order, store location and parent', async (t) => {
  const { root, store, file, put, capture } = await setup(t)
  await put('z', 'abc')
  await put('a', 'xyz')
  const a = required(await capture(), 'a')
  await utimes(file('a'), 100, 100)
  const b = required(await capture({ parentId: a.id }), 'b')
  assert.notEqual(a.id, b.id)
  assert.equal((await loadBaseline(store, b)).parentId, a.id)
  assert.equal(a.baselineHash, b.baselineHash)
  const other = await setup(t)
  await other.put('a', 'xyz')
  await other.put('z', 'abc')
  assert.equal((await scanManifest(other.root)).baselineHash, b.baselineHash)
  await put('a', 'ABC')
  await utimes(file('a'), 100, 100)
  assert.notEqual((await scanManifest(root)).baselineHash, b.baselineHash)
})

test('B0 / Git commits, dirty edits, deleted tracked files and ignored additions', async (t) => {
  const { root, file, put, store, capture } = await setup(t)
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'core.hooksPath=.disabled-hooks',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      { cwd: root, encoding: 'utf8' }
    )
  try {
    git('--version')
  } catch (e) {
    if (errorInfo(e).code === 'ENOENT') return t.skip('Git unavailable')
    throw e
  }
  git('init', '-q')
  await put('.gitignore', 'ignored.js\n')
  await put('gone.js')
  await put('app.js', 'old')
  git('add', '-A')
  git('commit', '-qm', 'base')
  await rm(file('gone.js'))
  await put('app.js', 'dirty')
  await put('new.js')
  const index = await readFile(file('.git/index'))
  const before = await loadBaseline(store, await capture())
  assert.deepEqual(await readFile(file('.git/index')), index)
  assert.deepEqual(Object.keys(before.files), ['.gitignore', 'app.js', 'new.js'])
  assert.equal(before.files['app.js'].sha256, sha256('dirty'))
  await put('app.js', 'fixed')
  await rm(file('new.js'))
  await put('ignored.js')
  git('add', '-A')
  git('commit', '-qm', 'member')
  assert.equal(git('status', '--porcelain'), '')
  assert.deepEqual(
    diffManifest(before, await scanManifest(root)).map((x) => [x.path, x.type]),
    [
      ['app.js', 'modified'],
      ['ignored.js', 'added'],
      ['new.js', 'deleted'],
    ]
  )
})

test('B0 / protected paths, dependencies, links and project outputs', async (t) => {
  const { root, store, file, put } = await setup(t)
  for (const name of [
    '.env.local',
    '.env.example',
    '.npmrc',
    'id_ed25519',
    'foo.pem',
    'auth.json',
    '.neko-data/x',
    '.relay/x',
    'node_modules/x',
    '.venv/x',
    'dist/song',
    'protected/x',
    'main.js',
  ])
    await put(name)
  await link(file('main.js'), file('alias'))
  await symlink(store, file('junction'), 'junction')
  const opts = { protectedPaths: [file('protected')] }
  const a = await scanManifest(root, opts)
  assert.equal(a.count, 0)
  const unprotected = await scanManifest(root)
  assert.throws(() => diffManifest(a, unprotected), { code: 'POLICY_MISMATCH' })
  assert.equal(a.excluded.length, 15)
  const b = await scanManifest(root, { ...opts, includeOutputs: ['dist'] })
  assert.deepEqual(Object.keys(b.files), ['dist/song'])
  assert.throws(() => diffManifest(a, b), { code: 'POLICY_MISMATCH' })
  await assert.rejects(scanManifest(root, { includeOutputs: ['.env'] }), { code: 'INVALID_POLICY' })
})

test('B0 / replacing a source with a link must not report a deletion', async (t) => {
  const { root, file, put } = await setup(t)
  await put('app.js')
  const a = await scanManifest(root)
  await link(file('app.js'), file('copy'))
  const after = await scanManifest(root)
  assert.throws(() => diffManifest(a, after), { code: 'PATH_EXCLUDED' })
})

test('B0 / concurrent mutation retries once and publishes only stable bytes', async (t) => {
  const { store, put, capture } = await setup(t)
  await put('a', 'old')
  const b = await loadBaseline(
    store,
    await capture({ onProgress: ({ attempt }: { attempt: number }) => attempt === 1 && put('a', 'new') })
  )
  assert.equal(b.files.a.sha256, sha256('new'))
  await assert.rejects(
    capture({ onProgress: ({ attempt }: { attempt: number }) => put('a', String(attempt)) }),
    {
      code: 'WORKSPACE_CHANGED',
    }
  )
  assert.deepEqual(await readdir(store), [b.id])
})

test('B0 / corrupt manifest, object and forged receipt fail verification', async (t) => {
  const { store, put, capture } = await setup(t)
  await put('x', 'abc')
  const a = required(await capture(), 'a')
  const dir = path.join(store, a.id)
  await assert.rejects(loadBaseline(store, { ...a, id: '../' }), { code: 'BASELINE_CORRUPT' })
  await writeFile(path.join(dir, 'objects', sha256('abc')), 'bad')
  await assert.rejects(loadBaseline(store, a), { code: 'BASELINE_CORRUPT' })
  await writeFile(path.join(dir, 'manifest.json'), '{}')
  await assert.rejects(loadBaseline(store, a), { code: 'BASELINE_CORRUPT' })
})

test('B0 / reject overlap, cancellation and oversized files without publishing', async (t) => {
  const { root, store, file, put, capture } = await setup(t)
  await mkdir(file('store'))
  await assert.rejects(captureBaseline(root, file('store')), { code: 'STORE_OVERLAP' })
  await put('big')
  const controller = new AbortController()
  await assert.rejects(capture({ signal: controller.signal, onProgress: () => controller.abort() }), {
    name: 'AbortError',
  })
  await truncate(file('big'), limits.fileBytes + 1)
  await assert.rejects(capture(), { code: 'BASELINE_LIMIT' })
  assert.deepEqual(await readdir(store), [])
})

// Small reproducible fixtures for the three project shapes, independent of private source trees.

const cases: [string, Record<string, string | Buffer>, string, string, string][] = [
  [
    'music / no Git',
    {
      'index.html': '<audio src="assets/song.wav"></audio>\r\n',
      'assets/song.wav': Buffer.from([82, 73, 70, 70, 0, 255]),
      'src/player.js': 'export const track = 1',
      'server.mjs': 'export const port = 3000',
      'style.css': 'audio { width: 100% }',
      'package.json': '{}',
      'README.md': '云汐',
    },
    'src/player.js',
    'assets/song.wav',
    'src/queue.js',
  ],
  [
    'TypeScript / shared modules',
    {
      'package.json': '{"workspaces":["packages/*"]}',
      'packages/api/index.ts': 'export const id = 1',
      'packages/shared/types.ts': 'export type ID = number',
      'packages/web/legacy.ts': 'export {}',
    },
    'packages/shared/types.ts',
    'packages/web/legacy.ts',
    'packages/web/view.ts',
  ],
  [
    'Python / package',
    {
      'pyproject.toml': '[project]\nname="fixture"',
      'src/app/__init__.py': '',
      'src/app/api.py': 'def run(): pass',
      'tests/test_old.py': 'def test_old(): pass',
    },
    'src/app/api.py',
    'tests/test_old.py',
    'tests/test_api.py',
  ],
]
for (const [name, files, edit, remove, add] of cases) {
  test(`B0 / ${name} / reproducible B0 to B1 without Git`, async (t) => {
    const { root, file, store, put, capture } = await setup(t)
    for (const [key, data] of Object.entries(files)) await put(key, data)
    const receipt = required(await capture(), 'receipt')
    await put(edit, 'changed')
    await rm(file(remove))
    await put(add, 'added')
    const b = await loadBaseline(store, await capture({ parentId: receipt.id }))
    const a = await loadBaseline(store, receipt)
    assert.equal(b.parentId, a.id)
    assert.equal(a.count, Object.keys(files).length)
    assert.equal(a.files[edit].sha256, sha256(files[edit]))
    assert.deepEqual(Object.fromEntries(diffManifest(a, b).map((c) => [c.path, c.type])), {
      [edit]: 'modified',
      [remove]: 'deleted',
      [add]: 'added',
    })
    assert.deepEqual(diffManifest(b, await scanManifest(root)), [])
  })
}

async function pool(t: import('node:test').TestContext) {
  const fixture = await setup(t)
  const workspaces = path.join(path.dirname(fixture.root), 'ws')
  await mkdir(workspaces)
  const create = (receipt: Parameters<typeof createMemberWorkspace>[0]['receipt'], options = {}) =>
    createMemberWorkspace({
      project: fixture.root,
      store: fixture.store,
      workspaces,
      receipt,
      ...options,
    })
  return { ...fixture, workspaces, create }
}

function runGit(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=.git/hooks', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  })
}

function hasGit(t: import('node:test').TestContext) {
  try {
    execFileSync('git', ['--version'])
    return true
  } catch (err) {
    if (errorInfo(err).code !== 'ENOENT') throw err
    t.skip('Git unavailable')
    return false
  }
}

test('worktree / clean Git repository keeps its private files, history, index and worktree list', async (t) => {
  if (!hasGit(t)) return
  const { root, put, file, capture, create, workspaces } = await pool(t)
  const host = (...args: string[]) => runGit(root, ...args)
  host('init', '-q')
  await put('app.js', 'visible')
  await put('.env', 'must remain private')
  await put('private/notes.md', 'not authorized')
  host('add', '-f', 'app.js', '.env', 'private/notes.md')
  host('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'private history')
  host('remote', 'add', 'origin', 'https://invalid.example/private')
  assert.equal(host('status', '--porcelain'), '')
  const index = await readFile(file('.git/index'))
  const layout = host('worktree', 'list', '--porcelain')
  const receipt = await capture({ protectedPaths: [file('private')] })
  const member = await create(receipt)
  const git = (...args: string[]) => runGit(member.root, ...args)
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD').trim(), 'HEAD')
  assert.equal(git('rev-parse', '--git-common-dir').trim(), '.git')
  assert.equal(git('remote'), '')
  assert.equal(git('ls-tree', '--name-only', '-r', 'HEAD').trim(), 'app.js')
  assert.equal(git('rev-list', '--count', '--all').trim(), '1')
  assert.notEqual(git('rev-parse', 'HEAD'), host('rev-parse', 'HEAD'))
  for (const name of ['.git/commondir', '.git/objects/info/alternates', '.env', 'private/notes.md'])
    await assert.rejects(readFile(path.join(member.root, name)), { code: 'ENOENT' })
  assert.deepEqual(await readdir(workspaces), [path.basename(member.root)])
  assert.deepEqual(await readFile(file('.git/index')), index)
  assert.equal(host('worktree', 'list', '--porcelain'), layout)
})

for (const tracked of [true, false]) {
  test(`W01–W07 / parallel members from ${tracked ? 'dirty Git' : 'ordinary folder'}`, async (t) => {
    if (!hasGit(t)) return
    const { root, file, put, store, capture, create } = await pool(t)
    const host = (...args: string[]) => runGit(root, ...args)
    if (tracked) {
      host('init', '-q')
      await put('app.js', 'committed')
      await put('deleted.js')
      host('add', '-A')
      host('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'original')
      await rm(file('deleted.js'))
      await put('app.js', 'staged')
      host('add', 'app.js')
    }
    const head = tracked && host('rev-parse', 'HEAD')
    const index = tracked && (await readFile(file('.git/index')))
    await put('app.js', 'dirty')
    await put('new.js', 'untracked')
    await put('.gitignore', 'ignored.txt\n')
    await put('ignored.txt', 'ignored\r\n')
    await put('src/.gitattributes', '*.txt text eol=lf\n')
    await put('src/歌词.txt', 'first\r\nsecond\r\n')
    await put('audio.bin', Buffer.from([0, 255, 1]))
    await put('.env', 'skip')
    await put('private/key.txt')
    await put('dist/keep.js')
    const receipt = await capture({ includeOutputs: ['dist'], protectedPaths: [file('private')] })
    const before = await loadBaseline(store, receipt)
    await put('new.js', 'user edit after capture')
    const [a, b] = await Promise.all([create(receipt), create(receipt)])
    assert.notEqual(a.root, b.root)
    for (const w of [a, b]) {
      assert.equal(w.mode, 'local-git')
      assert.ok((await readdir(w.root)).includes('.git'))
      assert.equal(runGit(w.root, 'rev-parse', 'HEAD').trim(), w.baseCommit)
      assert.equal(runGit(w.root, 'remote'), '')
      assert.equal(runGit(w.root, 'status', '--porcelain'), '')
      assert.equal(runGit(w.root, 'show', 'HEAD:ignored.txt'), 'ignored\r\n')
      assert.equal(runGit(w.root, 'show', 'HEAD:src/歌词.txt'), 'first\r\nsecond\r\n')
      assert.equal(await readFile(path.join(w.root, 'new.js'), 'utf8'), 'untracked')
      assert.equal(await readFile(path.join(w.root, 'app.js'), 'utf8'), 'dirty')
      for (const rel of ['.env', 'private', 'deleted.js', '.git/objects/info/alternates'])
        await assert.rejects(readFile(path.join(w.root, rel)), { code: 'ENOENT' })
    }
    const edit = (w: { root: string }, content: string) => writeFile(path.join(w.root, 'app.js'), content)
    await Promise.all([edit(a, 'member A'), edit(b, 'member B')])
    runGit(a.root, 'commit', '-qam', 'member A')
    assert.equal(runGit(a.root, 'status', '--porcelain'), '')
    assert.equal(runGit(b.root, 'rev-parse', 'HEAD').trim(), b.baseCommit)
    assert.equal(await readFile(path.join(b.root, 'app.js'), 'utf8'), 'member B')
    const scan = (w: { root: string }) => scanManifest(w.root, workspacePolicy(before, w.root))
    assert.deepEqual(
      diffManifest(before, await scan(a)).map((c) => c.path),
      ['app.js']
    )
    await writeFile(path.join(b.root, 'src', '歌词.txt'), 'changed')
    await rm(path.join(b.root, 'ignored.txt'))
    runGit(b.root, 'reset', '--hard', required(b.baseCommit, 'base commit'))
    assert.equal((await scan(b)).baselineHash, required(receipt, 'receipt').baselineHash)
    assert.equal(await readFile(path.join(a.root, 'app.js'), 'utf8'), 'member A')
    assert.equal(await readFile(file('app.js'), 'utf8'), 'dirty')
    assert.equal(await readFile(file('new.js'), 'utf8'), 'user edit after capture')
    await loadBaseline(store, receipt)
    if (tracked) {
      assert.equal(host('rev-parse', 'HEAD'), head)
      assert.deepEqual(await readFile(file('.git/index')), index)
    } else assert.ok(!(await readdir(root)).includes('.git'))
  })
}

test('W10 / missing Git uses independent copies and supports B1 inheritance', async (t) => {
  const { store, put, create, capture, workspaces } = await pool(t)
  const missing = { git: path.join(workspaces, 'missing-git.exe') }
  await put('a', 'same')
  await put('b', 'same')
  const receipt = await capture()
  const a = await create(receipt, missing)
  assert.equal(a.mode, 'manifest')
  assert.equal(a.baseCommit, null)
  assert.deepEqual((await readdir(a.root)).sort(), ['a', 'b'])
  await writeFile(path.join(a.root, 'a'), 'next')
  const next = await captureBaseline(a.root, store, { parentId: required(receipt, 'receipt').id })
  assert(next)
  const b = await create(next, missing)
  assert.equal(await readFile(path.join(b.root, 'a'), 'utf8'), 'next')
  assert.equal(await readFile(path.join(b.root, 'b'), 'utf8'), 'same')
  await loadBaseline(store, receipt)
})

test('W11 / reject overlapping roots, parent repository, corruption and broken Git', async (t) => {
  const { root, store, put, create, capture, workspaces } = await pool(t)
  await put('x')
  const receipt = await capture()
  for (const dir of [root, store])
    await assert.rejects(create(receipt, { workspaces: dir }), { code: 'WORKSPACE_OVERLAP' })
  await writeFile(path.join(workspaces, '.git'), 'gitdir: elsewhere')
  await assert.rejects(create(receipt), { code: 'WORKSPACE_IN_REPO' })
  await rm(path.join(workspaces, '.git'))
  await assert.rejects(
    create(receipt, { git: process.execPath }),
    (e) => e instanceof Error && 'code' in e && typeof e.code === 'number'
  )
  await assert.rejects(create({ ...receipt, manifestHash: 'bad' }), { code: 'BASELINE_CORRUPT' })
  await assert.rejects(create(receipt, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.deepEqual(await readdir(workspaces), [])
})

test('W11 / long paths, inherited Git selectors and empty baselines', async (t) => {
  if (!hasGit(t)) return
  const { put, root, create, capture } = await pool(t)
  const empty = await create(await capture())
  assert.equal(runGit(empty.root, 'ls-files'), '')
  const long = `${'nested-folder/'.repeat(20)}file.js`
  await put(long, 'deep')
  const receipt = await capture()
  const overrides = {
    GIT_DIR: path.join(root, '.git'),
    GIT_WORK_TREE: root,
    GIT_INDEX_FILE: path.join(root, 'host.index'),
    GIT_OBJECT_DIRECTORY: path.join(root, 'host.objects'),
  }
  const saved = { ...process.env }
  let member: Awaited<ReturnType<typeof create>>
  try {
    Object.assign(process.env, overrides)
    member = await create(receipt)
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
  assert.deepEqual(await readdir(root), ['nested-folder'])
  assert.equal(runGit(member.root, 'show', `HEAD:${long}`), 'deep')
  assert.equal(runGit(member.root, 'status', '--porcelain'), '')
})
