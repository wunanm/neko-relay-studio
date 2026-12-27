import { taskFixture, callFixture } from '../src/orchestration/sparseFixture.mts'
// Real wall clock and real localhost HTTP. No credentials or model requests.
import { tcpPort } from '../src/tcpPort.mts'
import { verificationRoot } from './verification-temp.mts'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import path from 'node:path'
import { executeTurn, type TurnRequest } from '../src/orchestration/turnWorker.mts'
import { installFlights, binding, digest } from '../src/orchestration/flights.mts'
const dir = await mkdtemp(path.join(verificationRoot, 'turn-soak-'))
console.log(dir)
const file = path.join(dir, 'soak.sqlite')
const seconds = 240,
  count = 12
const server = createServer((req, res) => {
  req.resume()
  const n = Number(req.url?.slice(1))
  received[n] = (received[n] ?? 0) + 1
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.write('0\n')
  let sec = 0
  const timer = setInterval(() => {
    sec++
    if (n !== 0 || sec > 90) res.write(`${sec}\n`)
    if (sec >= seconds) {
      clearInterval(timer)
      res.end()
    }
  }, 1000)
  res.once('close', () => clearInterval(timer))
})
const received = Array(count).fill(0)
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const now = Date.now(),
  port = tcpPort(server)
const open = () => {
  const db = new DatabaseSync(file)
  db.exec(
    'PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS core_tasks(id TEXT PRIMARY KEY,body TEXT)'
  )
  return { db, api: installFlights(db, file) }
}
const { db } = open()
const calls = Array.from({ length: count }, (_, n) =>
  callFixture({
    id: `turn-${n}`,
    taskId: 'task',
    agentId: 'fake',
    attemptId: `attempt-${n}`,
    nodeId: `node-${n}`,
    modelId: 'local',
    status: 'running',
    startedAt: new Date(now).toISOString(),
    connection: { connectionId: 'loopback' },
    effectivePermissions: { exec: 'none', maxRuntimeMs: 330000 },
  })
)
const task = taskFixture({
  id: 'task',
  orchestration: {
    status: 'running',
    invocations: calls,
    nodeStates: Object.fromEntries(calls.map((c) => [c.nodeId, { currentAttemptId: c.attemptId }])),
  },
})
db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(task.id, JSON.stringify(task))
for (const c of calls)
  db.prepare(
    'INSERT INTO core_flights(id,task,binding,ticket,owner,deadline,pulse) VALUES(?,?,?,?,?,?,?)'
  ).run(c.id, task.id, binding(task, c), digest(c.id), 0, now + 330000, now)
db.close()
const jobs = calls.map((c, n) =>
  executeTurn({ file, id: c.id, taskId: task.id, ticket: c.id, context: {}, input: {} }, async () => ({
    connection: c.connection,
    modelId: c.modelId,
    async run(r: TurnRequest) {
      assert(r.bindAccount({ accountKey: 'test' }))
      const res = await fetch(`http://127.0.0.1:${port}/${n}`, { method: 'POST', signal: r.signal })
      let text = ''
      assert(res.body)
      for await (const chunk of res.body) {
        const part = Buffer.from(chunk).toString()
        text += part
        r.onDelta({ type: 'reasoning_delta', summaryDelta: part })
      }
      const values = text.trim().split('\n').map(Number)
      assert.deepEqual(
        values,
        Array.from({ length: seconds + 1 }, (_, i) => i).filter((i) => n || i === 0 || i > 90)
      )
      return { status: 'succeeded', summary: 'complete', usage: { input: 1, output: values.length } }
    },
  }))
)
let reopens = 0
try {
  while (true) {
    const { db, api } = open()
    let closed = false
    try {
      const active = api.take(task)
      assert(active)
      assert.equal(active.length, count)
      assert.equal(api.take(task), null)
      const watching = Promise.all(
        calls.map((c) =>
          api.observe(
            task,
            c,
            new AbortController().signal,
            () => closed,
            () => {}
          )
        )
      )
      const result = await Promise.race([watching, delay(12000, null, { ref: false })])
      if (result) {
        assert(result.every((r) => r.status === 'succeeded'))
        await Promise.all(jobs)
        break
      }
      closed = true
      await watching
      reopens++
      const stats = db.prepare('SELECT count(*) n,min(pulse) pulse FROM core_flights').get()
      assert(stats)
      assert.equal(stats.n, count)
      assert(typeof stats.pulse === 'number')
      if (Date.now() - now < seconds * 1000) assert(Date.now() - stats.pulse < 10000)
      console.log(
        'monitor reopen',
        reopens,
        Date.now() - now,
        received.reduce((n, x) => n + x, 0)
      )
    } finally {
      api.close()
      db.close()
    }
  }
  assert.deepEqual(received, Array(count).fill(1))
  const result = {
    elapsedMs: Date.now() - now,
    reopens,
    streams: count,
    silentSeconds: 90,
    requests: received,
  }
  await writeFile(path.join(dir, 'proof.json'), JSON.stringify(result, null, 2))
  console.log('PASS', result)
} finally {
  server.closeAllConnections()
  server.close()
}
