import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { createApiStore } from './apiStore.mts'
import { createOrchestrationApi } from './api.mts'
import { historyPage, installTerminalJournal } from './terminalJournal.mts'

const call = {
  id: 'invocation-1',
  agentId: 'author',
  nodeId: 'work1',
  native: { id: 'copy-1', revision: 1, key: 'author' },
}
const make = (seq: number, taskId = 'task-1', c = call) => ({
  taskId,
  invocationId: c.id,
  agentId: c.agentId,
  nodeId: c.nodeId,
  workspaceId: c.native.id,
  row: { seq, channel: 'message', text: `public ${seq}`, at: new Date(seq * 1000).toISOString() } as {
    seq: number
    channel: string
    text: string
    at: string
    payload?: string
  },
})
function setup(t: import('node:test').TestContext, limits?: Parameters<typeof installTerminalJournal>[1]) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE core_tasks(id TEXT PRIMARY KEY);INSERT INTO core_tasks VALUES('task-1'),('task-2')")
  return { db, log: installTerminalJournal(db, limits) }
}

test('terminal journal / stable pagination during concurrent output and workspace isolation', (t) => {
  const { db, log } = setup(t)
  for (let i = 1; i <= 170; i++) {
    assert(log.write(make(i)))
    assert(!log.write(make(i)))
    assert(log.write(make(i, 'task-2')))
  }
  const newest = log.page('task-1', call)
  assert.equal(newest.rows.length, 64)
  assert(newest.older)
  assert(!newest.missing)
  log.write(make(171))
  const next = log.page('task-1', call, newest.rows[0].seq)
  const head = log.page('task-1', call, next.rows[0].seq)
  assert(!head.older)
  assert(!head.missing)
  assert.deepEqual(
    [...head.rows, ...next.rows, ...newest.rows].map((r) => r.seq),
    Array.from({ length: 170 }, (_, i) => i + 1)
  )
  for (const override of [
    { agentId: 'other' },
    { native: { ...call.native, id: 'copy-2' } },
    { nodeId: 'work2' },
  ])
    assert.deepEqual(log.page('task-1', { ...call, ...override }).rows, [])
  db.exec("DELETE FROM core_tasks WHERE id='task-1'")
  assert.equal(log.page('task-1', call).rows.length, 0)
  assert.equal(required(log.page('task-2', call).rows.at(-1), 'at').seq, 170)
})
test('terminal journal / per-task and global retention, missing prefix and old snapshots', (t) => {
  const { db, log } = setup(t, { perTask: 5, total: 7 })
  for (let i = 1; i <= 8; i++) log.write(make(i))
  assert.deepEqual(
    log.page('task-1', call).rows.map((r) => r.seq),
    [4, 5, 6, 7, 8]
  )
  for (let i = 1; i <= 5; i++) log.write(make(i, 'task-2'))
  assert.equal(required(db.prepare('SELECT count(*) AS n FROM core_terminal').get(), 'get').n, 7)
  const result = log.page('task-1', call)
  assert(result.missing && !result.older)
  assert.deepEqual(
    result.rows.map((r) => r.seq),
    [7, 8]
  )
  const prev = historyPage({ ...call, terminal: [make(8).row] })
  assert(!prev.archived && prev.missing)
  const invalid = make(9)
  invalid.row.channel = 'raw'
  assert.throws(() => log.write(invalid))
  const extra = make(10)
  extra.row.payload = 'private'
  log.write(extra)
  assert(!JSON.stringify(log.page('task-1', call)).includes('private'))
})
test('terminal journal / hard kill before a task snapshot preserves all published rows', {
  timeout: 60000,
}, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-journal-'))
  const file = path.join(root, 'orchestration.sqlite')
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 }))
  const original = createApiStore(file)
  await original.open()
  original.close()
  const db = new DatabaseSync(file)
  db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(
    'task-1',
    JSON.stringify({
      id: 'task-1',
      title: 'history',
      updatedAt: new Date().toISOString(),
      orchestration: { status: 'completed', invocations: [{ ...call, status: 'succeeded' }], events: [] },
    })
  )
  db.close()
  const module = pathToFileURL(path.join(import.meta.dirname, 'apiStore.mts')).href
  const code = `import {createApiStore} from ${JSON.stringify(module)};
    const store=createApiStore(${JSON.stringify(file)});await store.open();
    const call=${JSON.stringify(call)},make=${make.toString()};
    for(let i=1;i<=150;i++)store.terminal.write(make(i));
    process.send('written');setInterval(()=>{},20000);`
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const exit = once(child, 'exit')
  t.after(() => {
    if (child.exitCode == null && !child.signalCode) child.kill('SIGKILL')
  })
  const [msg] = await Promise.race([once(child, 'message'), exit])
  assert.equal(msg, 'written')
  assert(child.kill('SIGKILL'))
  await exit
  const api = createOrchestrationApi({ dataFile: path.join(root, 'tasks.json'), env: {}, broadcast() {} })
  try {
    const route = '/api/orchestration/tasks/task-1/terminal/'
    const get = async (id: string) => api.handle('GET', route + id)
    const { body } = await get(call.id)
    assert(body.archived && !body.degraded)
    assert(Array.isArray(body.rows))
    assert.equal(body.rows.at(-1).seq, 150)
    const older = (await get(`${call.id}/87`)).body.rows
    assert(Array.isArray(older))
    assert.equal(older.at(-1).seq, 86)
    assert.equal((await get('missing')).status, 404)
    assert.equal((await get(`${call.id}/0`)).status, 404)
    assert.equal((await api.handle('POST', route + call.id, {})).status, 404)
    const restored = (await api.handle('GET', '/api/orchestration/tasks/task-1')).body.task
    assert(restored && typeof restored === 'object' && 'orchestration' in restored)
    const state = restored.orchestration
    assert(state && typeof state === 'object' && 'invocations' in state && Array.isArray(state.invocations))
    assert.equal(state.invocations[0].terminal.at(-1).seq, 150)
  } finally {
    api.close()
  }
})
