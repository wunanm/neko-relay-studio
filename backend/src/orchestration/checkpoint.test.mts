import { required } from '../required.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { captureBaseline } from './workspace/baseline.mjs'
import { createMemberWorkspace } from './workspace/materialize.mjs'
import {
  collectChanges,
  listCheckpoints,
  listMemberWorkspaces,
  restoreCheckpoint,
  resumeMemberWorkspace,
  saveCheckpoint,
} from './workspace/checkpoint.mjs'

async function fixture(t: import('node:test').TestContext, git = false) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-restart-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const [project, store, workspaces] = ['project', 'store', 'pool'].map((n) => path.join(dir, n))
  for (const root of [project, store, workspaces]) await mkdir(root)
  await writeFile(path.join(project, 'app.js'), 'original')
  await writeFile(path.join(project, 'old'), 'old')
  const options = {
    project,
    store,
    workspaces,
    taskId: 'task1',
    memberId: 'cat',
    git: git ? 'git' : path.join(dir, 'no-git.exe'),
  }
  const receipt = await captureBaseline(project, store)
  assert(receipt)
  const w = await createMemberWorkspace({ ...options, receipt })
  const args = ({ id, revision } = w) => ({ ...options, id, revision })
  return { options, receipt, w, args }
}

test('checkpoint / Git-independent cumulative and incremental changes, explicit rollback keeps drafts', async (t) => {
  const { args, w, options } = await fixture(t, true)
  const file = (name: string) => path.join(w.root, name)
  await writeFile(file('app.js'), 'first\r\n')
  await writeFile(file('binary'), Buffer.from([0, 255]))
  await rm(file('old'))
  await writeFile(file('.env'), 'excluded')
  await rm(file('.git'), { recursive: true, force: true })
  const first = await saveCheckpoint(args())
  assert.deepEqual(
    first.changes.map((c) => [c.path, c.type]),
    [
      ['app.js', 'modified'],
      ['binary', 'added'],
      ['old', 'deleted'],
    ]
  )
  assert.deepEqual(first.excluded, [{ path: '.env', reason: 'sensitive' }])
  await writeFile(file('app.js'), 'second')
  const second = await saveCheckpoint(args(first.workspace))
  assert.deepEqual(
    second.sinceCheckpoint.map((c) => c.path),
    ['app.js']
  )
  await writeFile(file('app.js'), 'draft')
  const restored = await restoreCheckpoint({ ...args(second.workspace), targetRevision: 1 })
  assert.notEqual(restored.root, w.root)
  assert.equal(await readFile(file('app.js'), 'utf8'), 'draft')
  assert.equal(await readFile(path.join(restored.root, 'app.js'), 'utf8'), 'first\r\n')
  assert.deepEqual(await readFile(path.join(restored.root, 'binary')), Buffer.from([0, 255]))
  assert.ok(!(await readdir(restored.root)).includes('.env'))
  assert.deepEqual((await collectChanges(args(restored))).sinceCheckpoint, [])
  assert.deepEqual((await collectChanges(args(restored))).changes, first.changes)
  const latest = await restoreCheckpoint({ ...args(restored), targetRevision: 2 })
  const history = await listCheckpoints(args(latest))
  assert.deepEqual(
    history.map((h) => h.action),
    ['restore', 'restore', 'save', 'save', 'create']
  )
  assert.equal(history[0].checkpointId, second.workspace.checkpointId)
  assert.equal(await readFile(path.join(latest.root, 'app.js'), 'utf8'), 'second')
  assert.equal(await readFile(path.join(options.project, 'app.js'), 'utf8'), 'original')
})

// The child starts with only the host roots. Kill it after a completed checkpoint
// and during the next capture, bypassing finally handlers and in-memory state.
test('restart / killed process preserves unsaved files and last published checkpoint', async (t) => {
  const { options } = await fixture(t)
  const moduleURL = new URL('./workspace/checkpoint.mjs', import.meta.url).href
  const script = [
    'import {writeFile} from "node:fs/promises"; import path from "node:path";',
    `import {listMemberWorkspaces,saveCheckpoint} from ${JSON.stringify(moduleURL)};`,
    'const opts=JSON.parse(process.argv[1]);',
    'const [w]=await listMemberWorkspaces(opts);',
    'const file=path.join(w.root,"app.js");',
    'await writeFile(file,"saved");',
    'const {workspace}=await saveCheckpoint({...opts,...w});',
    'await writeFile(file,"newer");',
    'await saveCheckpoint({...opts,...workspace,onProgress(){process.kill(process.pid,"SIGKILL")}});',
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(options)], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let errors = ''
  child.stderr.on('data', (chunk) => {
    errors += chunk
  })
  const [code] = await once(child, 'close')
  assert.notEqual(code, 0)
  assert.equal(errors, '')
  const [w] = await listMemberWorkspaces(options)
  assert.ok(w && !('error' in w))
  assert.equal(w.revision, 1)
  assert.equal(w.memberId, 'cat')
  assert.equal(w.taskId, 'task1')
  const attached = await resumeMemberWorkspace({ ...options, ...w })
  assert.equal(attached.recovered, 'attached')
  assert.deepEqual(
    attached.sinceCheckpoint.map((c) => c.path),
    ['app.js']
  )
  assert.equal(await readFile(path.join(w.root, 'app.js'), 'utf8'), 'newer')
  await rm(w.root, { recursive: true })
  const rebuilt = await resumeMemberWorkspace({ ...options, ...w })
  assert.equal(rebuilt.recovered, 'rebuilt')
  assert.equal(await readFile(path.join(rebuilt.workspace.root, 'app.js'), 'utf8'), 'saved')
  assert.deepEqual(rebuilt.sinceCheckpoint, [])
  await writeFile(path.join(rebuilt.workspace.root, 'app.js'), 'continued')
  const next = await saveCheckpoint({ ...options, ...rebuilt.workspace })
  assert.equal(next.workspace.revision, 3)
})

test('checkpoint / cancellation, concurrent writes and stale handles', async (t) => {
  const { w, args, options } = await fixture(t)
  const ac = new AbortController()
  await assert.rejects(
    saveCheckpoint({
      ...args(),
      signal: ac.signal,
      onProgress() {
        ac.abort()
      },
    }),
    { name: 'AbortError' }
  )
  assert.deepEqual(await listMemberWorkspaces(options), [w])
  const results = await Promise.allSettled([saveCheckpoint(args()), saveCheckpoint(args())])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(
    required(
      results.find((r) => r.status === 'rejected'),
      'find'
    ).reason.code,
    'STALE_WORKSPACE'
  )
  await assert.rejects(restoreCheckpoint(args()), { code: 'STALE_WORKSPACE' })
  const [winner] = await listMemberWorkspaces(options)
  assert.ok(winner && !('error' in winner))
  assert.equal(winner.revision, 1)
  assert.equal((await readdir(options.store)).length, 3) // original, one winner, member journal
})

test('checkpoint / corrupt object, replacement directory and broken journal fail closed per member', async (t) => {
  const { options, w, args, receipt } = await fixture(t)
  const other = await createMemberWorkspace({ ...options, receipt, memberId: 'other' })
  await writeFile(path.join(w.root, 'app.js'), 'changed')
  const { workspace: saved, changes } = await saveCheckpoint(args())
  assert(changes[0].after)
  await writeFile(path.join(options.store, saved.checkpointId, 'objects', changes[0].after.sha256), 'damaged')
  await assert.rejects(restoreCheckpoint(args(saved)), { code: 'BASELINE_CORRUPT' })
  await rename(w.root, `${w.root}-original`)
  await mkdir(w.root)
  await assert.rejects(resumeMemberWorkspace(args(saved)), { code: 'WORKSPACE_REPLACED' })
  const original = await restoreCheckpoint({ ...args(saved), targetRevision: 0 })
  assert.equal(await readFile(path.join(original.root, 'app.js'), 'utf8'), 'original')
  await writeFile(path.join(options.store, 'members', w.id, '1', 'record.json'), '{}')
  const history = await listCheckpoints(args(original))
  assert.equal(history[1].error, 'JOURNAL_CORRUPT')
  assert.equal(history[2].checkpointId, required(receipt, 'receipt').id)
  assert.equal((await resumeMemberWorkspace(args(original))).recovered, 'attached')
  await writeFile(path.join(options.store, 'members', w.id, '2', 'record.json'), '{}')
  const list = await listMemberWorkspaces(options)
  assert.deepEqual(
    list.find((item) => item.id === w.id),
    { id: w.id, error: 'JOURNAL_CORRUPT' }
  )
  assert.deepEqual(
    list.find((item) => item.id === other.id),
    other
  )
})
