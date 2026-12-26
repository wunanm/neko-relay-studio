// Exercise the packaged main executable as its own detached worker.
// A deliberately invalid connection must stop before any account or model I/O.
import { pathToFileURL } from 'node:url'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import assert from 'node:assert/strict'

const app = path.resolve(
  path.dirname(process.execPath),
  process.platform === 'darwin' ? '../Resources/app' : 'resources/app'
)
const { authorizeNative } = await import(
  pathToFileURL(path.join(app, 'backend/src/orchestration/native.mjs')).href
)
const { installFlights, binding, digest } = await import(
  pathToFileURL(path.join(app, 'backend/src/orchestration/flights.mjs')).href
)
const dir = await mkdtemp(path.join(tmpdir(), 'neko-package-turn-'))
const file = path.join(dir, 'turn.sqlite'),
  db = new DatabaseSync(file)
try {
  db.exec('PRAGMA journal_mode=WAL;CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT)')
  const flights = installFlights(db, file)
  const call = {
    id: 'demo',
    agentId: 'codex',
    modelId: 'offline',
    nodeId: 'work1',
    taskId: 'demo-task',
    attemptId: 'test',
    effectivePermissions: { exec: 'native', maxRuntimeMs: 30000 },
    connection: { connectionId: 'deliberately-invalid' },
    status: 'running',
    startedAt: new Date().toISOString(),
  }
  const task = {
    workspacePath: path.join(dir, 'site'),
    id: call.taskId,
    orchestration: {
      status: 'running',
      plan: { nodes: [{ id: call.nodeId, dependsOn: [], writeScope: ['file.txt'] }] },
      project: { references: [] } as {
        references: string[]
        nativeBase?: Awaited<ReturnType<typeof authorizeNative>>
      },
      invocations: [call],
      nodeStates: { work1: { currentAttemptId: call.attemptId } },
    },
  }
  // Run the real workspace setup and both packaged child roles. An invalid
  // connection is rejected by the receiver at the provider boundary.
  const home = path.join(dir, 'native')
  await mkdir(task.workspacePath)
  await writeFile(path.join(task.workspacePath, 'file.txt'), 'base')
  const s = task.orchestration
  s.project.nativeBase = await authorizeNative(home, task, { baseline: {} })
  db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(task.id, JSON.stringify(task))
  flights.launch(task, call, { home, input: { prompt: 'offline' }, context: { bytes: 7, saved: 0 } })
  const result = await flights.observe(
    task,
    call,
    new AbortController().signal,
    () => false,
    () => {}
  )
  assert.equal(result.reason, 'CONNECTION_CHANGED')
  const marker = db.prepare('SELECT executor,sent,received FROM core_flights').get()
  assert(marker)
  assert(marker.executor !== process.pid && marker.received && !marker.sent)
  const wire = db.prepare('SELECT * FROM core_inbox').get()
  assert(wire)
  assert(wire.receiver && wire.receiver !== marker.executor && wire.sealed && wire.applying)
  call.status = 'not_started'
  flights.settle(task)
  assert.equal(db.prepare('SELECT reply FROM core_inbox').get()?.reply, null)

  // Simulate a power cut after the receiver has durably sealed a reply.
  // Only the local finalizer may start. No connection is configured.
  const lost = {
    ...call,
    id: 'saved',
    status: 'running',
    effectivePermissions: { exec: 'none', maxRuntimeMs: 30000 },
  }
  s.invocations.push(lost)
  db.prepare('UPDATE core_tasks SET body=?').run(JSON.stringify(task))
  const stamp = binding(task, lost),
    progress = { context: {} },
    packet = JSON.stringify(progress)
  const reply = JSON.stringify({
    input: {},
    progress,
    result: { status: 'succeeded', summary: 'offline receipt', usage: { input: 7, output: 3 } },
  })
  db.prepare(
    'INSERT INTO core_flights(id,task,binding,owner,executor,deadline,pulse,rev,packet,checksum,sent) VALUES(?,?,?,0,0,?,0,1,?,?,?)'
  ).run(lost.id, task.id, stamp, Date.now() + 30000, packet, digest(stamp + packet), Date.now())
  db.prepare(
    'INSERT INTO core_inbox(id,original,opened,receiver,reply,checksum,sealed) VALUES(?,0,?,0,?,?,?)'
  ).run(lost.id, Date.now(), reply, digest(stamp + reply), Date.now())
  assert.deepEqual(flights.take(task), [lost])
  const recovered = await flights.observe(
    task,
    lost,
    new AbortController().signal,
    () => false,
    () => {}
  )
  assert.equal(recovered.summary, 'offline receipt')
  assert.equal(recovered.usage.output, 3)
  assert.equal(db.prepare("SELECT recovered FROM core_inbox WHERE id='saved'").get()?.recovered, 1)
  console.log('PASS packaged independent executor, receiver, preflight rejection and local-only recovery')
} finally {
  db.close()
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
