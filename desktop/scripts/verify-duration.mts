import { unpackTask } from '../../backend/src/orchestration/taskStorage.mjs'
// Wall-clock endurance. The streaming provider is local and counted separately
// from the real tasks. Reopen *only completed* task replicas, with no credentials.
import { tcpPort } from '../../backend/src/tcpPort.mjs'
import { verificationRoot } from '../../backend/scripts/verification-temp.mjs'
import { installFlights, binding, digest } from '../../backend/src/orchestration/flights.mjs'
import { executeTurn, type TurnRequest } from '../../backend/src/orchestration/turnWorker.mjs'
import { createOrchestrationApi } from '../../backend/src/orchestration/api.mjs'
import { DatabaseSync, backup } from 'node:sqlite'
import { fork } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import assert from 'node:assert/strict'

const duration = 126 * 60 * 1000
if (process.argv[2] === '--wire' && process.send) {
  const [{ file, port, c, index }] = await once(process, 'message')
  await executeTurn(
    { file, role: 'receiver', id: c.id, taskId: c.taskId, ticket: c.id, input: {} },
    async () => ({
      connection: c.connection,
      modelId: c.modelId,
      async run(r: TurnRequest) {
        assert(r.bindAccount({ accountKey: 'local' }))
        const res = await fetch(`http://127.0.0.1:${port}/${index}`, {
          method: 'POST',
          signal: r.signal,
        })
        let text = '',
          count = 0
        assert(res.body)
        for await (const chunk of res.body) {
          text += Buffer.from(chunk).toString()
          for (;;) {
            const end = text.indexOf('\n')
            if (end < 0) break
            assert.equal(Number(text.slice(0, end)), count++)
            text = text.slice(end + 1)
            if (count % 30 === 1) r.onRequestId(`local-${index}-${count}`)
          }
        }
        assert(!text)
        return { status: 'succeeded', summary: 'complete', usage: { input: 1, output: count } }
      },
    })
  )
  process.exit(0)
}
assert.equal(process.argv[2], '--endurance')
const batch = path.resolve(process.argv[3])
assert.equal(path.dirname(batch), verificationRoot)
assert(/^double-[\w-]+$/.test(path.basename(batch)))
const dir = await mkdtemp(path.join(verificationRoot, 'endurance-'))
console.log(dir)
const file = path.join(dir, 'wire.sqlite'),
  started = Date.now(),
  clock = performance.now()
const requests = [0, 0, 0],
  frames = [0, 0, 0],
  workers = [],
  copies = new Map(),
  observations = []
const server = createServer((req, res) => {
  const n = Number(req.url?.slice(1))
  assert.equal(req.method, 'POST')
  assert.equal(++requests[n], 1)
  req.resume()
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.write(`${frames[n]++}\n`)
  const timer = setInterval(() => {
    const elapsed = performance.now() - clock
    if (n !== 0 || elapsed % 600000 > 90000) res.write(`${frames[n]++}\n`)
    if (elapsed >= duration) {
      clearInterval(timer)
      res.end()
    }
  }, 1000)
  res.once('close', () => clearInterval(timer))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
function open() {
  const db = new DatabaseSync(file)
  db.exec(
    'PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS core_tasks(id TEXT PRIMARY KEY,body TEXT)'
  )
  return { db, api: installFlights(db, file) }
}
import type { JobRecord, RecordedCall } from '../../backend/src/contracts.mjs'
const calls = requests.map(
  (_, i) =>
    ({
      id: `turn-${i}`,
      taskId: 'soak',
      agentId: 'mock',
      attemptId: `attempt-${i}`,
      nodeId: `node-${i}`,
      modelId: 'loopback',
      status: 'running',
      startedAt: new Date(started).toISOString(),
      connection: { connectionId: 'local' },
      effectivePermissions: { exec: 'none', maxRuntimeMs: duration + 180000 },
    }) as RecordedCall
)
const task = {
  id: 'soak',
  orchestration: {
    status: 'running',
    invocations: calls,
    nodeStates: Object.fromEntries(calls.map((c) => [c.nodeId, { currentAttemptId: c.attemptId }])),
  },
} as JobRecord
{
  const { db } = open()
  db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(task.id, JSON.stringify(task))
  for (const [index, c] of calls.entries()) {
    const stamp = binding(task, c),
      packet = JSON.stringify({ context: {} })
    db.prepare(
      'INSERT INTO core_flights(id,task,binding,owner,executor,deadline,pulse,rev,packet,checksum) VALUES(?,?,?,0,0,?,?,1,?,?)'
    ).run(c.id, task.id, stamp, started + duration + 180000, started, packet, digest(stamp + packet))
    db.prepare('INSERT INTO core_inbox(id,original,opened,permit) VALUES(?,0,?,?)').run(
      c.id,
      Date.now(),
      digest(c.id)
    )
    const child = fork(process.argv[1], ['--wire'], { windowsHide: true })
    child.send({ file, c, index, port: tcpPort(server) })
    workers.push(child)
  }
  db.close()
}
const read = async (f: string) => JSON.parse(await readFile(f, 'utf8'))
async function auditSite(folder: string) {
  const source = path.join(folder, 'orchestration.sqlite')
  const db = new DatabaseSync(source, { readOnly: true })
  let s: ReturnType<typeof unpackTask>['orchestration'], id: string, target: string
  try {
    const row = db.prepare('SELECT body FROM core_tasks').get()
    if (!row) return
    ;({ id, orchestration: s } = unpackTask(db, String(row.body)))
    if (s.status !== 'completed') return
    target = path.join(dir, id)
    if (!copies.has(id)) {
      await mkdir(target)
      await backup(db, path.join(target, 'orchestration.sqlite'))
      copies.set(id, {
        id,
        folder,
        passes: 0,
        reads: 0,
        history: 0,
        signature: digest(JSON.stringify(s.invocations)),
      })
    }
    const stats = copies.get(id)
    assert.equal(digest(JSON.stringify(s.invocations)), stats.signature)
    const ledger = db.prepare('SELECT invocation_id,input_tokens,output_tokens FROM core_ledger').all()
    assert.equal(ledger.length, s.invocations.length)
    for (const c of s.invocations) {
      const l = ledger.find((l) => l.invocation_id === c.id)
      assert(l)
      assert.equal(l.input_tokens, c.usage?.input ?? null)
      assert.equal(l.output_tokens, c.usage?.output ?? null)
    }
    for (const [f, data] of Object.entries(s.documents)) {
      const file = path.resolve(folder, 'site', f)
      assert(file.startsWith(path.resolve(folder, 'site') + path.sep))
      if (data === null) await assert.rejects(readFile(file), { code: 'ENOENT' })
      else {
        assert(typeof data === 'string')
        assert.equal(digest(await readFile(file)), digest(data))
      }
    }
  } finally {
    db.close()
  }
  const api = createOrchestrationApi({ dataFile: path.join(target, 'tasks.json'), broadcast() {}, env: {} })
  const stats = copies.get(id),
    route = `/api/orchestration/tasks/${id}`
  try {
    await api.start()
    const { body } = await api.handle('GET', route)
    assert(body.task && typeof body.task === 'object' && 'orchestration' in body.task)
    const state = body.task.orchestration
    assert(
      state &&
        typeof state === 'object' &&
        'status' in state &&
        'invocations' in state &&
        Array.isArray(state.invocations)
    )
    assert.equal(state.status, 'completed')
    assert.equal(state.invocations.length, s.invocations.length)
    for (const c of s.invocations.filter((c: { native?: { id?: string } }) => c.native?.id)) {
      let cursor = '',
        seen = Infinity
      for (;;) {
        const { status, body: p } = await api.handle('GET', `${route}/terminal/${c.id}${cursor}`)
        assert.equal(status, 200)
        assert.equal(p.invocationId, c.id)
        assert(!p.missing && !p.degraded)
        const rows = p.rows
        assert(Array.isArray(rows))
        assert(
          rows.every((r: { seq: number }, i: number) => r.seq < seen && (!i || r.seq === rows[i - 1].seq + 1))
        )
        stats.reads++
        stats.history += rows.length
        if (!p.older) break
        seen = rows[0].seq
        cursor = `/${seen}`
      }
    }
    stats.passes++
  } finally {
    await api.close()
  }
}
async function check() {
  let r: { runs: Array<{ dir?: string; name: string; code: number }> }
  try {
    r = await read(path.join(batch, 'results.json'))
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT') return
    throw e
  }
  for (const item of r.runs) {
    if (!item.dir || path.dirname(item.dir) !== verificationRoot) continue
    if (item.name === 'stability-run') {
      for (const run of await read(path.join(item.dir, 'runs.json')))
        if (!run.code) await auditSite(path.join(item.dir, run.name))
    } else if (!item.code) await auditSite(item.dir)
  }
}
try {
  while (true) {
    const { db, api } = open()
    let closed = false
    try {
      assert.equal(api.take(task)?.length, 3)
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
      const result = await Promise.race([watching, delay(60000, null, { ref: false })])
      if (result) {
        for (const [i, r] of result.entries()) {
          assert.equal(r.status, 'succeeded')
          assert.equal(r.usage.output, frames[i])
          calls[i].status = r.status
        }
        api.settle(task)
        assert.equal(
          db.prepare('SELECT count(*) n FROM core_inbox WHERE recovered=1 AND reply IS NULL').get()?.n,
          3
        )
        break
      }
      closed = true
      await watching
      const pulse = db.prepare('SELECT min(pulse) AS pulse FROM core_flights').get()?.pulse
      assert(typeof pulse === 'number')
      const age = Date.now() - pulse
      assert(age < 15000)
      await check()
      const row = {
        elapsed: Date.now() - started,
        age,
        frames: [...frames],
        rss: process.memoryUsage().rss,
        projects: copies.size,
      }
      observations.push(row)
      console.log('MINUTE', observations.length, JSON.stringify(row))
      await writeFile(
        path.join(dir, 'progress.json'),
        JSON.stringify({ observations, projects: [...copies.values()] }, null, 2)
      )
    } finally {
      api.close()
      db.close()
    }
  }
  await check()
  const result = {
    started,
    elapsed: Date.now() - started,
    monotonic: performance.now() - clock,
    requests,
    frames,
    observations,
    projects: [...copies.values()],
  }
  await writeFile(path.join(dir, 'proof.json'), JSON.stringify(result, null, 2))
  assert(result.elapsed >= duration && result.monotonic >= duration && observations.length >= 110)
  assert.deepEqual(requests, [1, 1, 1])
  assert(copies.size >= 3)
  console.log('PASS', result.elapsed, copies.size, requests, frames)
} finally {
  server.closeAllConnections()
  server.close()
  for (const child of workers) if (child.exitCode === null && !child.signalCode) child.kill()
}
