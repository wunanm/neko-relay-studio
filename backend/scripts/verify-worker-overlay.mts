import { unpackTask } from './verification-evidence.mts'
// Run only in the disposable network lab. The control files mark
// power/link changes and hold fixture credentials. All client API access uses
// a real HTTPS socket across the two Tailscale interfaces.
import assert from 'node:assert/strict'
import { randomBytes, createHash, X509Certificate } from 'node:crypto'
import { request, createServer } from 'node:https'
import { TLSSocket } from 'node:tls'
import { networkInterfaces } from 'node:os'
import { mkdir, readFile, writeFile, rename, stat } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'

const [mode, host, client] = process.argv.slice(2)
const dir = '/tmp/rt'
const name = 'worker.neko-lab.ts.net',
  port = 18443
const authority = `${name}:${port}`
const control = (key: string) => join(dir, key)
const read = async (key: string) => readFile(control(key), 'utf8')
const hash = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex')
const write = async (key: string, value = 'ok') => {
  await writeFile(control(`${key}.partial`), value, { mode: 0o600, flag: 'wx' })
  await rename(control(`${key}.partial`), control(key))
}
assert.equal(process.env.NEKO_ISOLATED_LAB, 'yes')
assert((await stat(dir)).isDirectory())
assert.match(host, /^100\.64\.0\.\d+$/)
assert.match(client, /^100\.64\.0\.\d+$/)
assert.notEqual(host, client)
assert(networkInterfaces().tailscale0?.some((r) => r.address === (mode === 'serve' ? host : client)))
const workspacePath = control('跨网络 中文工作区')
const tasks = '/api/orchestration/tasks'
const input = {
  idempotencyKey: 'same-task',
  title: '离线工作机验收',
  command: 'reply OK',
  workspacePath,
  mode: 'single',
  singleAgent: 'lab',
  approvalPolicy: { plan: 'auto', merge: 'auto' },
}
// Only the lab coordinator needs to wait for an entire guest OS to boot.
// The worker itself, model accounting and HTTPS request deadlines stay intact.
async function until<T>(check: () => Promise<T>, limit = process.env.NEKO_LAB_BOOT === '1' ? 900000 : 90000) {
  const end = Date.now() + limit
  do {
    const value = await check()
    if (value) return value
    await pause(100)
  } while (Date.now() < end)
  throw Error(`Timed out at ${mode}`)
}
const exists = (key: string) =>
  stat(control(key)).then(
    () => true,
    (e) => {
      if (e.code === 'ENOENT') return false
      throw e
    }
  )
async function serve() {
  const { startWorker } = await import('../src/headless.mts')
  const { tcpPort } = await import('../src/tcpPort.mts')
  let calls = 0
  const received: { path?: string; key: unknown; task: string }[] = [],
    errors: unknown[] = []
  const sink = createServer(
    { key: await read('localhost.key'), cert: await read('localhost.crt') },
    async (req, res) => {
      try {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        assert.equal(req.method, 'POST')
        assert.equal(req.headers.authorization, undefined)
        assert.deepEqual(Object.keys(body).sort(), ['status', 'task'])
        assert.equal(body.status, 'completed')
        assert.match(body.task, /^[a-f0-9]{10}$/)
        received.push({ path: req.url, key: req.headers['idempotency-key'], task: body.task })
        res.writeHead(req.url === '/bad' ? 503 : 204)
        res.end()
      } catch (e) {
        errors.push(e)
        res.destroy()
      }
    }
  )
  await once(sink.listen(0, '127.0.0.1'), 'listening')
  const hook = `https://127.0.0.1:${tcpPort(sink)}`
  const token = randomBytes(32).toString('base64url')
  await write('session', token)
  await mkdir(workspacePath)
  const dataDir = control('db')
  const env = {
    NEKO_WORKER_TOKEN: token,
    NEKO_WORKER_PORT: String(port),
    NEKO_WORKER_ADDRESS: host,
    NEKO_WORKER_DNS: name,
    NEKO_WORKER_CERT: control('relay.crt'),
    NEKO_WORKER_KEY: control('relay.key'),
    NEKO_NOTIFICATIONS_ENABLED: '1',
    NEKO_WEBHOOKS: JSON.stringify(['/good', '/bad'].map((p) => ({ kind: 'json', url: hook + p }))),
  }
  const agent = {
    agentId: 'lab',
    modelId: 'local-fixture',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run() {
      calls++
      await write('started')
      await until(() => exists('link-down'))
      await pause(2500)
      return { status: 'succeeded', summary: 'OK', usage: { input: 15, output: 3, cached: 9 } }
    },
  }
  const open = () =>
    startWorker({
      env,
      dataDir,
      orchestration: {
        localAgents: [agent],
        checks: { delivery: (prompt: string, out: string) => prompt === 'reply OK' && out === 'OK' },
      },
    })
  let server = await open()
  try {
    await write('ready')
    await until(() => exists('link-down'))
    const db = new DatabaseSync(join(dataDir, 'orchestration.sqlite'), { readOnly: true })
    try {
      const first = await until(() => {
        const row = db.prepare('SELECT body FROM core_tasks').get()
        if (typeof row?.body !== 'string') return
        const task = unpackTask(db, row.body)
        if (task.orchestration.status !== 'completed') return
        const notices = db.prepare('SELECT delivery,elapsed FROM core_notices ORDER BY delivery').all()
        if (notices.length < 2 || notices.some((n) => n.delivery === 'pending')) return
        assert.deepEqual(
          notices.map((n) => n.delivery),
          ['accepted', 'failed']
        )
        assert.equal(received.length, 2)
        assert.deepEqual(received.map((r) => r.path).sort(), ['/bad', '/good'])
        assert.equal(new Set(received.map((r) => r.key)).size, 2)
        assert(received.every((r) => r.task === hash(task.id).slice(0, 10)))
        assert.deepEqual(errors, [])
        assert.equal(db.prepare('SELECT count(*) n FROM core_ledger').get()?.n, 1)
        assert.equal(calls, 1)
        console.log('PASS completed offline, single call, HTTPS notices', JSON.stringify(notices))
        return task.id
      })
      assert.equal(first, await read('task-id'))
    } finally {
      db.close()
    }
    await write('finished-offline')
    await until(() => exists('restart'))
    await server.shutdown()
    server = await open()
    await write('reopened')
    await until(() => exists('stop'))
    assert.equal(calls, 1)
    assert.equal(received.length, 2)
    console.log('PASS restarted without replaying either delivery or provider')
  } finally {
    await server.shutdown()
    sink.closeAllConnections()
    sink.close()
  }
}
async function remote() {
  const token = await read('session'),
    ca = await read('lab-ca.crt')
  const pin = new X509Certificate(await read('relay.crt')).fingerprint256
  const auth = `Basic ${Buffer.from(`neko:${token}`).toString('base64')}`
  const call = (path: string, body?: object, status = 200, headers = {}) =>
    new Promise<string>((resolve, reject) => {
      const req = request(
        {
          hostname: host,
          port,
          servername: name,
          ca,
          agent: false,
          method: body ? 'POST' : 'GET',
          path,
          headers: {
            Host: authority,
            Origin: `https://${authority}`,
            Authorization: auth,
            'Content-Type': 'application/json',
            ...headers,
          },
          signal: AbortSignal.timeout(12000),
        },
        (res) => {
          try {
            assert(res.socket instanceof TLSSocket && res.socket.authorized)
            assert.equal(res.socket.localAddress, client)
            assert.equal(res.socket.remoteAddress, host)
            assert.equal(res.socket.getPeerCertificate().fingerprint256, pin)
            assert.equal(res.statusCode, status, path)
          } catch (e) {
            res.resume()
            return reject(e)
          }
          const chunks: Buffer[] = []
          res.on('data', (d) => chunks.push(d))
          res.on('error', reject)
          res.on('end', () => {
            try {
              const text = Buffer.concat(chunks).toString('utf8')
              assert(!text.includes(token))
              resolve(text)
            } catch (e) {
              reject(e)
            }
          })
        }
      )
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  const json = async (path: string, body?: object, status = 200) => JSON.parse(await call(path, body, status))
  const get = (path: string) => json(path)
  assert.equal((await get('/api/health')).worker, true)
  if (mode === 'create') {
    await call('/api/health', undefined, 401, { Authorization: 'Basic bad' })
    await call('/api/health', undefined, 403, { Origin: 'https://other.invalid' })
    await call('/api/health', undefined, 403, { Host: 'localhost' })
    await call('/api/fs/pick-directory', {}, 403)
    const page = await call('/')
    assert.match(page, /\/assets\/[^"]+\.js/)
    const task = (await json(tasks, input, 201)).task
    await write('task-id', task.id)
    console.log('PASS TLS and UI, withheld invalid credentials and origin, created', hash(task.id))
    return
  }
  assert(['reconnect', 'recover'].includes(mode))
  const id = await read('task-id'),
    route = `${tasks}/${id}`
  const task = (await get(route)).task
  assert.equal(task.id, id)
  assert.equal(task.orchestration.status, 'completed')
  assert.equal(task.orchestration.invocations.length, 1)
  const { ledger } = await get(`${route}/ledger`)
  assert.equal(ledger.length, 1)
  assert.equal(ledger[0].invocationId, task.orchestration.invocations[0].id)
  assert.deepEqual([ledger[0].inputTokens, ledger[0].outputTokens], [15, 3])
  const digest = hash(JSON.stringify([task.id, task.updatedAt, ledger]))
  if (mode === 'reconnect') await write('digest', digest)
  else {
    assert.equal((await json(tasks, input, 201)).task.id, id)
    assert.equal((await json(tasks, { ...input, command: 'different' }, 409)).code, 'IDEMPOTENCY_KEY_REUSED')
    assert.deepEqual((await get(`${route}/ledger`)).ledger, ledger)
    assert.equal(await read('digest'), digest)
  }
  console.log('PASS', mode, 'matching task and ledger', digest)
}
if (mode === 'serve') await serve()
else await remote()
