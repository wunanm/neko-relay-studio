import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { required } from '../required.mts'
import { completedTurn, recoverReply, rememberLookup } from './drivers/codex/receipt.mts'
import { digest, installFlights } from './flights.mts'
import { consume } from './inbox.mts'
import { authorizeNative } from './native.mts'
import { taskFixture } from './sparseFixture.mts'
import { saveCheckpoint, terminalTarget } from './workspace/checkpoint.mts'
import { createMemberWorkspace } from './workspace/materialize.mts'

const p = {
  session: { threadId: 't' },
  requestId: 'one',
  account: { accountKey: 'account' },
  completion: { turnId: 'one', hash: digest('done'), usage: { input: 6, output: 8 } },
}
const cwd = path.resolve('.')
const thread = {
  id: 't',
  cwd,
  turns: [
    {
      id: 'one',
      status: 'completed',
      items: [
        { type: 'agentMessage', phase: 'commentary', text: 'working' },
        { type: 'agentMessage', phase: 'final_answer', text: 'done' },
      ],
    },
  ],
}
test('receipt / exact last turn, thread, directory, output digest and final meter only', () => {
  assert.deepEqual(required(completedTurn(thread, p, cwd), 'completedTurn').usage, p.completion.usage)
  assert.equal(
    required(
      completedTurn(
        thread,
        Object.assign({}, p, { completion: undefined, usage: { input: 1, output: 2 } }),
        cwd
      ),
      'completedTurn'
    ).usage,
    undefined
  )
  for (const mutate of [
    (t: { id: string }) => {
      t.id = 'another'
    },
    (t: { cwd: string }) => {
      t.cwd = path.join(cwd, 'other')
    },
    (t: { turns: { status: string }[] }) => {
      t.turns[0].status = 'inProgress'
    },
    (t: { turns: { items: { text: string }[] }[] }) => t.turns[0].items.pop(),
    (t: { turns: { items: { text: string }[] }[] }) => {
      t.turns[0].items[1].text = 'partial'
    },
    (t: { turns: unknown[] }) => t.turns.push({ id: 'new' }),
    (t: { turns: { error?: unknown }[] }) => {
      t.turns[0].error = { message: 'failed' }
    },
  ]) {
    const copy = structuredClone(thread)
    mutate(copy)
    assert.equal(completedTurn(copy, p, cwd), undefined)
  }
})
for (const mode of [
  'race',
  'aborted',
  'afterStop',
  'mismatch',
  'corrupt',
  'expired',
  'notSent',
  'otherExecutor',
]) {
  test(`receipt / ${mode}`, async () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec(
        "CREATE TABLE core_tasks(id TEXT PRIMARY KEY, body TEXT NOT NULL); INSERT INTO core_tasks VALUES('t','{}')"
      )
      installFlights(db, ':memory:')
      const stamp = 'b',
        id = 'c'
      db.prepare(`INSERT INTO core_flights(id,task,binding,owner,executor,deadline,pulse,sent)
        VALUES(?,'t',?,1,?,?,0,?)`).run(
        id,
        stamp,
        mode === 'otherExecutor' ? 0 : process.pid,
        mode === 'expired' ? 1 : Date.now() + 30000,
        mode === 'notSent' ? null : 1
      )
      db.exec("INSERT INTO core_inbox(id,original,opened) VALUES('c',1,1)")
      rememberLookup(db, id, stamp, { home: cwd, input: {}, workspacePath: cwd })
      if (mode === 'corrupt') db.exec("UPDATE core_lookup SET contract='{}'")
      const ctl = new AbortController()
      if (mode === 'aborted') ctl.abort()
      let count = 0
      const query = async () => {
        count++
        if (mode === 'afterStop') db.exec('UPDATE core_flights SET stop=1')
        return mode === 'mismatch'
          ? { ...required(completedTurn(thread, p, cwd), 'completed receipt'), receipt: 'two' }
          : completedTurn(thread, p, cwd)
      }
      const r = await Promise.all([1, 2].map(() => recoverReply(db, id, stamp, p, ctl.signal, query)))
      assert.equal(count, ['race', 'afterStop', 'mismatch'].includes(mode) ? 1 : 0)
      assert.equal(r.filter(Boolean).length, mode === 'race' ? 1 : 0)
      if (mode === 'race') {
        const receipt = consume(db, id, stamp)
        assert.equal(receipt.result.summary, 'done')
        assert(receipt.progress.lookup)
      }
      assert.throws(() => consume(db, id, stamp))
    } finally {
      db.close()
    }
  })
}
test('terminal / isolated active snapshot, stable completed member path, foreign and replaced targets rejected', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'shell-check-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6 }))
  const project = path.join(dir, 'project'),
    home = path.join(dir, 'native')
  await mkdir(project)
  await writeFile(path.join(project, 'source.txt'), 'base')
  const initialC = { id: 'a', agentId: 'agent', taskId: 'task', status: 'succeeded' },
    c: typeof initialC & { native?: object } = initialC
  const state = { invocations: [c], project: {} as { nativeBase?: object }, status: 'running' }
  const task = taskFixture({ id: 'task', workspacePath: project, orchestration: state })
  const receipt = required(await authorizeNative(home, task, { baseline: {} }), 'native base')
  state.project.nativeBase = receipt
  const options = { project, store: path.join(home, 'base'), workspaces: path.join(home, 'ws') }
  const w = await createMemberWorkspace({ ...options, taskId: task.id, memberId: c.agentId, receipt })
  const file = path.join(w.root, 'source.txt')
  await writeFile(file, 'saved')
  c.native = (await saveCheckpoint({ ...options, ...w })).workspace
  await writeFile(file, 'still working')
  const target = await terminalTarget(home, task, c.id)
  assert(target.preview)
  assert.notEqual(target.cwd, w.root)
  assert.equal(await readFile(path.join(target.cwd, 'source.txt'), 'utf8'), 'saved')
  await writeFile(path.join(target.cwd, 'source.txt'), 'temporary')
  assert.ok('dispose' in target)
  await target.dispose()
  await assert.rejects(lstat(target.cwd), { code: 'ENOENT' })
  assert.equal(await readFile(file, 'utf8'), 'still working')
  await assert.rejects(terminalTarget(home, task, '../../other'))
  await assert.rejects(terminalTarget(home, taskFixture({ ...task, id: 'other' }), c.id))
  state.status = 'completed'
  assert.equal((await terminalTarget(home, task, c.id)).cwd, w.root)
  c.agentId = 'other'
  await assert.rejects(terminalTarget(home, task, c.id))
  c.agentId = 'agent'
  await rename(w.root, path.join(options.workspaces, 'swapped'))
  await mkdir(w.root)
  await assert.rejects(terminalTarget(home, task, c.id), { code: 'WORKSPACE_REPLACED' })
  c.native = { ...c.native, checkpointId: 'wrong' }
  await assert.rejects(terminalTarget(home, task, c.id))
})
