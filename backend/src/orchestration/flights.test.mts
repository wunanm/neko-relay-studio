import { callFixture, taskFixture, stateFixture } from './sparseFixture.mts'
import { required } from '../required.mts'
import { tcpPort } from '../tcpPort.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { digest, binding, installFlights } from './flights.mts'
import { executeTurn } from './turnWorker.mts'
import { once } from 'node:events'

async function setup(t: import('node:test').TestContext, manual = true) {
  const dir = await mkdtemp(path.join(tmpdir(), 'flight-'))
  const file = path.join(dir, 'test.db')
  const db = new DatabaseSync(file)
  t.after(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
  })
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE core_tasks(id TEXT PRIMARY KEY, body TEXT)')
  const api = installFlights(db, file)
  const c = callFixture({
    id: 'once',
    taskId: 'task',
    attemptId: 'attempt',
    status: 'running',
    agentId: 'codex',
    modelId: 'demo',
    nodeId: 'plan',
    effectivePermissions: { exec: 'none', maxRuntimeMs: 30000 },
    connection: { connectionId: 'fixture' },
    startedAt: new Date().toISOString(),
  })
  const task = taskFixture({
    id: 'task',
    orchestration: {
      status: 'running',
      invocations: [c],
      nodeStates: { plan: { currentAttemptId: c.attemptId } },
    },
  })
  db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(task.id, JSON.stringify(task))
  const ticket = 'secret'
  if (manual)
    db.prepare(
      'INSERT INTO core_flights(id,task,binding,ticket,owner,deadline,pulse) VALUES(?,?,?,?,?,?,?)'
    ).run(c.id, task.id, binding(task, c), digest(ticket), 0, Date.now() + 30000, Date.now())
  const run = (fn: (request: import('./turnWorker.mts').TurnRequest) => Promise<object>) =>
    executeTurn({ file, id: c.id, taskId: task.id, ticket, input: {}, context: {} }, async () => ({
      modelId: 'demo',
      connection: { connectionId: c.connection.connectionId },
      run: fn,
    }))
  const follow = (ctl = new AbortController()) =>
    api.observe(
      task,
      c,
      ctl.signal,
      () => false,
      () => {}
    )
  return { file, db, c, task, api, run, follow }
}
test('flight / parallel claims and two host reopens never resubmit', async (t) => {
  const { db, c, task, api, run, follow } = await setup(t)
  let count = 0
  const finish = Promise.withResolvers()
  const turn = async (r: {
    bindAccount: (arg1: { accountKey: string }) => unknown
    onRequestId: (arg1: string) => void
  }) => {
    assert(r.bindAccount({ accountKey: 'one' }))
    r.onRequestId('request')
    count++
    await finish.promise
    return { status: 'succeeded', summary: 'final', usage: { input: 8, output: 1 } }
  }
  const first = run(turn)
  await run(turn)
  assert.deepEqual(api.take(task), [c])
  assert.equal(api.take(task), null)
  api.close()
  assert.deepEqual(api.take(task), [c])
  const result = follow()
  finish.resolve(undefined)
  await first
  assert.equal((await result).summary, 'final')
  assert.equal(count, 1)
  assert.equal((await follow()).usage.input, 8)
  c.status = 'succeeded'
  api.settle(task)
  assert.equal(required(db.prepare('SELECT packet FROM core_flights').get(), 'get').packet, null)
  await run(turn)
  assert.equal(count, 1)
})
test('flight / missing executor, rejected binding and damaged result stop without retry', async (t) => {
  const { db, c, task, api, run, follow } = await setup(t)
  api.take(task)
  await run(async () => ({ status: 'succeeded', summary: 'valid' }))
  c.attemptId = 'another'
  assert.equal((await follow()).status, 'unknown')
  c.attemptId = 'attempt'
  db.exec("UPDATE core_flights SET packet='{}'")
  assert.equal((await follow()).status, 'unknown')
  db.exec('UPDATE core_flights SET rev=0,received=NULL,pulse=0')
  assert.equal((await follow()).status, 'unknown')
})
test('flight / cancellation reaches active provider and preserves uncertainty', async (t) => {
  const { api, task, run, follow } = await setup(t)
  api.take(task)
  const ctl = new AbortController()
  const job = run(
    async (r: { bindAccount: (arg1: { accountKey: string }) => unknown; signal: AbortSignal }) => {
      assert(r.bindAccount({ accountKey: 'one' }))
      ctl.abort()
      await once(r.signal, 'abort')
      return { status: 'unknown' }
    }
  )
  await new Promise((r) => setImmediate(r))
  assert.equal((await follow(ctl)).status, 'unknown')
  await job
})
test('flight / real detached binary can only claim once and refuses mismatched account', {
  timeout: 30000,
}, async (t) => {
  const { file, db, c, task, api, follow } = await setup(t, false)
  api.launch(task, c, { home: path.dirname(file), input: {}, context: {} })
  assert.throws(() => api.launch(task, c, { home: path.dirname(file), input: {}, context: {} }))
  const result = await follow()
  assert.equal(result.status, 'not_started')
  const row = required(db.prepare('SELECT * FROM core_flights').get(), 'row')
  assert(row.executor && row.executor !== process.pid)
  assert.equal(row.sent, null)
})

// The mock supplier owns the independent counter. Losing the consumer of
// the stream or losing the executor must never produce a second HTTP POST.
for (const die of [false, true])
  test(`flight / real HTTP stream, ${die ? 'executor killed' : 'new monitor and late receipt'}`, {
    timeout: 30000,
  }, async (t) => {
    const { createServer } = await import('node:http')
    const { spawn } = await import('node:child_process')
    const { pathToFileURL } = await import('node:url')
    const { db, c, task, api, follow } = await setup(t)
    let posts = 0
    const replies: { end: (arg1: string) => void }[] = []
    const server = createServer((req, res) => {
      assert.equal(req.method, 'POST')
      posts++
      req.resume()
      res.writeHead(200, { 'content-type': 'text/plain', 'x-request-id': 'bill-once' })
      res.write('first chunk')
      replies.push(res)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const port = tcpPort(server)
    const file = required(db.prepare('PRAGMA database_list').get(), 'get').file
    const module = pathToFileURL(path.join(import.meta.dirname, 'turnWorker.mts')).href
    const code = `import {executeTurn} from ${JSON.stringify(module)};
    await executeTurn(${JSON.stringify({ file, id: c.id, taskId: task.id, ticket: 'secret', input: {}, context: {} })},async()=>({
      modelId:'demo',connection:{connectionId:'fixture'},run:async r=>{
        if(!r.bindAccount({accountKey:'account'}))throw Error('binding rejected');
        const res=await fetch('http://127.0.0.1:${port}/completion',{method:'POST',signal:r.signal});
        r.onRequestId(res.headers.get('x-request-id'));
        let text='';
        for await(const chunk of res.body){
          text+=Buffer.from(chunk).toString();
          if(text==='first chunk')process.send('streaming');
        }
        return {status:'succeeded',summary:text,usage:{input:3,output:2}};
      }}));
    process.exit(0)`
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const ended = once(child, 'exit')
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill()
    })
    const [msg] = await Promise.race([once(child, 'message'), ended])
    assert.equal(msg, 'streaming')
    assert.equal(required(db.prepare('SELECT received FROM core_flights').get(), 'get').received, null)
    assert.deepEqual(api.take(task), [c])
    api.close()
    assert.deepEqual(api.take(task), [c])
    const receipt = follow()
    if (die) child.kill('SIGKILL')
    else replies[0].end('last chunk')
    await ended
    const result = await receipt
    if (die) assert.equal(result.status, 'unknown')
    else {
      assert.equal(result.summary, 'first chunklast chunk')
      assert.deepEqual(result.usage, { input: 3, output: 2 })
    }
    assert.equal(posts, 1)
  })

test('flight / the final turn is recovered before advancing into a new automated test', async () => {
  const { createEngine } = await import('./engine.mts')
  const { advance, interrupted } = await import('./graph.mts')
  const { restore } = await import('./recovery.mts')
  const call = callFixture({
    id: 'call',
    taskId: 'task',
    kind: 'execution',
    agentId: 'writer',
    nodeId: 'work1',
    attemptId: 'a',
    status: 'running',
    effectivePermissions: { exec: 'native', maxRuntimeMs: 5000 },
    native: { id: 'ws', checkpointId: 'snap' },
  })
  const time = new Date().toISOString()
  const task: import('../contracts.mjs').JobRecord = taskFixture({
    id: 'task',
    orchestration: {
      status: 'running',
      plan: { strategy: 'team', nodes: [{ id: 'work1', writeScope: ['src/a.ts'] }] },
      attempts: [{ id: 'a', status: 'running' }],
      invocations: [call],
      nodeStates: { work1: { status: 'running', currentAttemptId: 'a' } },
      decisions: [],
      executionLeases: [{ invocationId: call.id, status: 'held' }],
      reservations: [{ invocationId: call.id, unit: 'calls', status: 'held' }],
      project: { engineering: true, test: 'check.mjs' },
      policy: { automation: { maxReworks: 1 } },
    },
  })
  const unexpected = () => assert.fail('reattaching must not initiate a new operation')
  const engine = createEngine({
    agents: [],
    hash: JSON.stringify,
    checks: {},
    environment: unexpected,
    independent: unexpected,
    mcp: undefined,
    pythonExecutable: undefined,
    pythonWheels: undefined,
    fileOptions: { protectedPaths: [] },
    imagesFor: unexpected,
    skillsFor: unexpected,
    resources: undefined,
    deliver: unexpected,
    browser: unexpected,
    saveImages: unexpected,
    readImage: unexpected,
    isOnline: () => true,
    learningStamp: unexpected,
    onSummary: undefined,
    onTerminal: undefined,
    nativeHome: '',
    read: unexpected,
    flights: () => ({
      launch: unexpected,
      take: unexpected,
      settle: unexpected,
      committed: unexpected,
      close: unexpected,
      async observe() {
        return {
          status: 'succeeded',
          summary: 'ok',
          nativeFiles: { 'src/a.ts': 'export const a=4;' },
          usage: { input: 10, output: 1 },
        }
      },
    }),
    update(_id, _event, step) {
      const db = new DatabaseSync(':memory:')
      try {
        const s = step(task, time, db)
        if (!s) return
        task.orchestration = s
        return task
      } finally {
        db.close()
      }
    },
  })
  await new Promise<void>((done) => engine.rejoin(task, [call], done))
  const s = task.orchestration
  assert.equal(s.invocations[0].status, 'succeeded')
  assert.equal(s.status, 'running')
  const restart = interrupted(stateFixture(s), time)
  assert.equal(required(restart, 'restart').status, 'reconnecting')
  const resumed = restore(stateFixture(restart), 'engine', time)
  const next = advance(resumed)
  assert.equal(required(next, 'next').status, 'testing')
  assert.equal(required(interrupted(stateFixture(next), time), 'interrupted').status, 'awaiting_test')
  assert.equal(required(next, 'next').invocations.length, 1)
  assert.equal(required(next, 'next').reservations[0].actualAmount, 1)
  engine.close()
})

// Stand in for the provider only. Use the production receiver, local worker,
// SQLite fencing and observation path. The independent HTTP endpoint counts POSTs.
for (const fault of ['live', 'sealed', 'lost', 'damaged', 'claimed', 'cancelled']) {
  test(`inbox / original executor is gone, ${fault}`, { timeout: 30000 }, async (t) => {
    const { createServer } = await import('node:http')
    const { spawn } = await import('node:child_process')
    const { db, c, task, api, follow } = await setup(t)
    const file = required(db.prepare('PRAGMA database_list').get(), 'get').file
    assert(typeof file === 'string')
    let posts = 0
    const replies: { end: (arg1: string) => void }[] = []
    const server = createServer((req, res) => {
      posts++
      assert.equal(req.method, 'POST')
      req.resume()
      res.writeHead(200, { 'x-request-id': 'one' })
      res.write('alpha')
      replies.push(res)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const packet = JSON.stringify({ context: {} })
    db.prepare('UPDATE core_flights SET executor=0,rev=1,packet=?,checksum=?,ticket=NULL').run(
      packet,
      digest(binding(task, c) + packet)
    )
    db.prepare('INSERT INTO core_inbox(id,original,permit,opened) VALUES(?,0,?,?)').run(
      c.id,
      digest('wire'),
      Date.now()
    )
    const data = { file, id: c.id, taskId: task.id, ticket: 'wire', role: 'receiver', input: {} }
    const code = `import {executeTurn} from ${JSON.stringify(new URL('./turnWorker.mts', import.meta.url))};
      await executeTurn(${JSON.stringify(data)},async()=>({modelId:'demo',connection:{connectionId:'fixture'},
        async run(r){
          if(!r.bindAccount({accountKey:'one'}))throw Error('rejected');
          const res=await fetch('http://127.0.0.1:${tcpPort(server)}/',{method:'POST',signal:r.signal});
          r.onRequestId(res.headers.get('x-request-id'));process.send('started');
          return {status:'succeeded',summary:await res.text(),usage:{input:5,output:8}};
        }}));
      process.exit(0)`
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const ended = once(child, 'exit')
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill()
    })
    assert.equal((await Promise.race([once(child, 'message'), ended]))[0], 'started')
    await executeTurn(data, async () => assert.fail('second receiver'))
    api.take(task)
    api.close()
    assert.deepEqual(api.take(task), [c])
    const early = fault === 'live' ? follow() : null
    if (fault === 'lost') child.kill('SIGKILL')
    else replies[0].end('beta')
    await ended
    if (fault === 'damaged') db.exec("UPDATE core_inbox SET reply='{}'")
    if (fault === 'claimed') db.exec('UPDATE core_inbox SET applying=1')
    if (fault === 'cancelled') db.exec('UPDATE core_flights SET stop=1')
    if (fault === 'sealed') db.exec('UPDATE core_flights SET pulse=0')
    const result = await (early ?? follow())
    if (fault === 'live' || fault === 'sealed') {
      assert.equal(result.summary, 'alphabeta')
      assert.equal(result.usage.output, 8)
      assert.equal(required(db.prepare('SELECT recovered FROM core_inbox').get(), 'get').recovered, 1)
      assert.equal((await follow()).summary, result.summary)
    } else assert.equal(result.status, 'unknown')
    assert.equal(posts, 1)
    c.status = result.status
    api.settle(task)
    assert.equal(required(db.prepare('SELECT reply FROM core_inbox').get(), 'get').reply, null)
  })
}
