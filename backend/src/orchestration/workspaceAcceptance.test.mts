import { required } from '../required.mts'
import { errorInfo } from '../errorInfo.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, utimes, link } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { captureBaseline, loadBaseline } from './workspace/baseline.mts'
import { createMemberWorkspace } from './workspace/materialize.mts'
import { listMemberWorkspaces, saveCheckpoint } from './workspace/checkpoint.mts'
import { resumeTeam, reviewWorkspaces, verifyReview } from './workspace/review.mts'

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.autocrlf=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgSign=false',
      '-c',
      'core.hooksPath=.git/hooks',
      ...args,
    ],
    { cwd, windowsHide: true, encoding: 'utf8' }
  )
const put = (root: string, name: string, data: string) => writeFile(path.join(root, name), data)
const read = (root: string, name: string) => readFile(path.join(root, name), 'utf8')
const remove = (root: string, name: string) => rm(path.join(root, name))

async function fixture(t: import('node:test').TestContext, tracked: boolean, gitProgram?: string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-223-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const [project, store, workspaces] = ['source', 'store', 'ws'].map((n) => path.join(dir, n))
  for (const root of [project, store, workspaces]) await mkdir(root)
  await put(project, 'shared.mjs', 'export default 0;\n')
  await put(project, 'remove.txt', 'old')
  if (tracked) {
    git(project, 'init', '-q')
    git(project, 'add', '-A')
    git(project, 'commit', '-qm', 'original')
    await put(project, 'shared.mjs', 'export default 1;\n')
    git(project, 'add', 'shared.mjs')
  }
  await put(project, 'shared.mjs', 'export default 2;\n')
  await put(project, 'notes.txt', 'mine')
  await put(project, '.env', 'excluded')
  const roots = { project, store, workspaces, git: gitProgram }
  const receipt = await captureBaseline(project, store)
  assert(receipt)
  const create = (memberId: string, taskId = 'parallel') =>
    createMemberWorkspace({ ...roots, receipt, taskId, memberId })
  return { roots, receipt, create }
}

const checkpointUrl = new URL('./workspace/checkpoint.mts', import.meta.url).href
const worker = [
  `import {saveCheckpoint} from ${JSON.stringify(checkpointUrl)};`,
  'import {writeFile,rm} from "node:fs/promises"; import path from "node:path";',
  'const {roots,w}=JSON.parse(process.argv[1]);',
  'const put=(n,s)=>writeFile(path.join(w.root,n),s);',
  'const a=w.memberId==="A";',
  'await put("shared.mjs",a?"export default 3;\\n":"export default 4;\\n");',
  'if(a) await put("new.txt","member A"); else await rm(path.join(w.root,"remove.txt"));',
  'const {workspace}=await saveCheckpoint({...roots,...w});',
  'process.on("message",async()=>{',
  '  if(!a) process.exit(0);',
  '  await put("draft.txt","newer than checkpoint");',
  '  await saveCheckpoint({...roots,...workspace,onProgress(){process.kill(process.pid,"SIGKILL")}});',
  '});',
  'process.send("saved");',
].join('\n')

function start(
  t: import('node:test').TestContext,
  roots: { project: string; store: string; workspaces: string; git: string | undefined },
  w: unknown
) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, JSON.stringify({ roots, w })], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let errors = ''
  required(child.stderr, 'child.stderr').on('data', (chunk) => {
    errors += chunk
  })
  const closed = once(child, 'close')
  t.after(() => {
    if (child.exitCode === null && !child.signalCode) child.kill()
  })
  const ready = Promise.race([
    once(child, 'message').then(([message]) => message),
    closed.then(() => errors || 'early exit'),
  ])
  return { child, ready, closed, errors: () => errors }
}

for (const tracked of [false, true]) {
  test('v2.2.3 / ' +
    (tracked ? 'dirty Git' : 'plain folder') +
    ' / parallel edits, crash, external edits and recovery', { timeout: 90000 }, async (t) => {
    if (tracked) {
      try {
        execFileSync('git', ['--version'])
      } catch (e) {
        if (errorInfo(e).code === 'ENOENT') return t.skip('Git unavailable')
        throw e
      }
    }
    const { roots, receipt, create } = await fixture(t, tracked)
    const { project, store } = roots
    const head = tracked && git(project, 'rev-parse', 'HEAD')
    const index = tracked && (await readFile(path.join(project, '.git/index')))
    const [a, b] = await Promise.all([create('A'), create('B')])
    const children = [start(t, roots, a), start(t, roots, b)]
    assert.deepEqual(await Promise.all(children.map((c) => c.ready)), ['saved', 'saved'])
    // Both writers are still alive when the user edits the same file and creates a name collision.
    await put(project, 'shared.mjs', 'export default 5;\n')
    await put(project, 'new.txt', 'user creation')
    await put(project, 'remove.txt', 'user keeps this')
    await remove(project, 'notes.txt')
    for (const c of children) c.child.send('continue')
    const [[exitA], [exitB]] = await Promise.all(children.map((c) => c.closed))
    assert.deepEqual(
      children.map((c) => c.errors()),
      ['', '']
    )
    assert.notEqual(exitA, 0)
    assert.equal(exitB, 0)
    await rm(b.root, { recursive: true, force: true, maxRetries: 4 })
    const records = await listMemberWorkspaces(roots)
    assert.equal(records.length, 2)
    assert.ok(records.every((w) => !('error' in w) && w.revision === 1))
    const task = { ...roots, taskId: 'parallel', workspaceIds: [a.id, b.id] }
    await assert.rejects(resumeTeam({ ...task, workspaceIds: [b.id, 'missing'] }), {
      code: 'WORKSPACE_MISMATCH',
    })
    const {
      recovered: [one, two],
      review: before,
    } = await resumeTeam(task)
    assert.equal(one.recovered, 'attached')
    assert.equal(two.recovered, 'rebuilt')
    assert.deepEqual(
      one.sinceCheckpoint.map((c) => c.path),
      ['draft.txt']
    )
    assert.deepEqual(two.sinceCheckpoint, [])
    assert.equal(await read(one.workspace.root, 'draft.txt'), 'newer than checkpoint')
    assert.equal(await read(one.workspace.root, 'shared.mjs'), 'export default 3;\n')
    assert.equal(await read(two.workspace.root, 'shared.mjs'), 'export default 4;\n')
    assert.equal(await read(one.workspace.root, 'new.txt'), 'member A')
    await assert.rejects(read(two.workspace.root, 'remove.txt'), { code: 'ENOENT' })
    const options = { ...roots, members: [one.workspace, two.workspace] }
    assert.deepEqual(before.drafts, [a.id])
    for (const [member, expected] of [
      [one, 3],
      [two, 4],
    ] as const) {
      const output = execFileSync(
        process.execPath,
        ['--input-type=module', '-e', 'import value from "./shared.mjs"; console.log(value)'],
        { cwd: member.workspace.root, encoding: 'utf8', windowsHide: true }
      )
      assert.equal(output.trim(), String(expected))
    }
    await put(two.workspace.root, 'continued.txt', 'resumed B')
    options.members = await Promise.all(
      options.members.map(async (w) => (await saveCheckpoint({ ...roots, ...w })).workspace)
    )
    const review = await reviewWorkspaces(options)
    assert.equal(review.ready, false)
    assert.deepEqual(review.drafts, [])
    assert.deepEqual(
      review.externalChanges.map((c) => [c.path, c.type]),
      [
        ['new.txt', 'added'],
        ['notes.txt', 'deleted'],
        ['remove.txt', 'modified'],
        ['shared.mjs', 'modified'],
      ]
    )
    assert.deepEqual(
      review.conflicts.filter((c) => c.kind === 'member').map((c) => c.path),
      ['shared.mjs']
    )
    assert.deepEqual(
      review.conflicts
        .filter((c) => c.kind === 'user')
        .map((c) => c.path)
        .sort(),
      ['new.txt', 'remove.txt', 'shared.mjs', 'shared.mjs']
    )
    await assert.rejects(verifyReview(options, review.reviewHash), { code: 'REVIEW_BLOCKED' })
    assert.equal(await read(project, 'shared.mjs'), 'export default 5;\n')
    assert.equal(await read(project, 'new.txt'), 'user creation')
    assert.equal(await read(project, 'remove.txt'), 'user keeps this')
    assert.equal(await read(project, '.env'), 'excluded')
    await assert.rejects(read(project, 'notes.txt'), { code: 'ENOENT' })
    await assert.rejects(read(project, 'continued.txt'), { code: 'ENOENT' })
    await loadBaseline(store, receipt)
    if (tracked) {
      assert.equal(git(project, 'rev-parse', 'HEAD'), head)
      assert.deepEqual(await readFile(path.join(project, '.git/index')), index)
    } else assert.ok(!(await readdir(project)).includes('.git'))
  })
}

test('v2.2.3 / stale approval, occupied and excluded paths, cross-task rejection', async (t) => {
  const { roots, create } = await fixture(t, false, path.join(tmpdir(), 'neko-missing-223.exe'))
  const a = await create('A')
  const b = await create('B')
  await put(a.root, 'new.txt', 'proposal')
  await put(b.root, 'other.txt', 'other')
  const save = async (w: { id: string; revision: number }) =>
    (await saveCheckpoint({ ...roots, ...w })).workspace
  const options = { ...roots, members: [await save(a), await save(b)] }
  const ready = await reviewWorkspaces(options)
  assert.equal(ready.ready, true)
  assert(ready.reviewHash)
  await verifyReview(options, ready.reviewHash)
  await put(roots.project, 'notes.txt', 'edit')
  await utimes(path.join(roots.project, 'notes.txt'), 100, 100)
  await assert.rejects(verifyReview(options, ready.reviewHash), { code: 'REVIEW_BLOCKED' })
  await put(roots.project, 'notes.txt', 'mine')
  await mkdir(path.join(roots.project, 'new.txt'))
  assert.equal((await reviewWorkspaces(options)).conflicts[0].kind, 'occupied')
  await rm(path.join(roots.project, 'new.txt'), { recursive: true })
  await link(path.join(roots.project, '.env'), path.join(roots.project, 'new.txt'))
  assert.equal((await reviewWorkspaces(options)).conflicts[0].kind, 'occupied')
  await remove(roots.project, 'new.txt')
  await put(a.root, 'new.txt', 'new draft')
  await assert.rejects(verifyReview(options, ready.reviewHash), { code: 'REVIEW_BLOCKED' })
  const other = await create('C', 'different')
  await assert.rejects(reviewWorkspaces({ ...roots, members: [options.members[0], other] }), {
    code: 'WORKSPACE_MISMATCH',
  })
  await save(options.members[0])
  await assert.rejects(verifyReview(options, ready.reviewHash), { code: 'STALE_WORKSPACE' })
})
