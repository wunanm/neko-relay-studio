// Run on one host by default. On Windows, optionally pass --wsl DISTRO USER
// /path/to/checkout for a real Linux worker across WSL localhost forwarding.
// Only test data, a random one-session secret, and a fixed model are used.
import { tcpPort } from '../src/tcpPort.mts'
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as pause } from 'node:timers/promises'
import { startWorker } from '../src/headless.mts'

const say = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-remote-'))
  const workspacePath = path.join(root, '跨系统 工作区')
  await mkdir(workspacePath)

  let server: Awaited<ReturnType<typeof startWorker>> | undefined
  let token = '',
    calls = 0
  const released = Promise.withResolvers()
  const open = async () => {
    server = await startWorker({
      env: { NEKO_WORKER_TOKEN: token, NEKO_WORKER_PORT: '0' },
      dataDir: path.join(root, 'db'),
      orchestration: {
        checks: { delivery: (prompt: string, out: string) => prompt === 'reply OK' && out === 'OK' },
        localAgents: [
          {
            agentId: 'fixture',
            modelId: 'local',
            health: { status: 'available' },
            capabilities: { tags: ['text'] },
            async run() {
              calls++
              say({ event: 'started', calls })
              await released.promise
              return { status: 'succeeded', summary: 'OK', usage: { input: 15, output: 3, cached: 9 } }
            },
          },
        ],
      },
    })
    say({ event: 'ready', port: tcpPort(server), workspacePath, os: process.platform, calls })
  }
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      if (!token) {
        assert.match(line, /^[a-zA-Z0-9_-]{43}$/)
        token = line
        await open()
      } else if (line === 'finish') {
        released.resolve(undefined)
      } else if (line === 'restart') {
        assert(server)
        await server.shutdown()
        await open()
      } else if (line === 'close') break
    }
  } finally {
    released.resolve(undefined)
    await server?.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

// Two test-only reverse proxies with a single, fixed loopback upstream. Drop
// the receipt after the create transaction commits, then change ports and
// return the duplicate request's receipt in delayed chunks.
async function lostReceipt(
  origin: string,
  route: string,
  input: object,
  auth: string,
  request: (path: string, body: object, status: number, base: string) => Promise<Response>
) {
  const links: ReturnType<typeof createServer>[] = [],
    seen: { status: number; id?: string }[] = []
  const add = async (drop: boolean) => {
    const proxy = createServer(async (req, res) => {
      try {
        if (req.method !== 'POST' || req.url !== route || req.headers.authorization !== auth) {
          res.writeHead(403).end()
          return
        }
        req.setEncoding('utf8')
        let body = ''
        for await (const part of req) {
          body += part
          if (body.length > 8192) throw Error('fixture too large')
        }
        const response = await fetch(origin + route, {
          method: 'POST',
          body,
          redirect: 'error',
          headers: { Authorization: auth, Connection: 'close', 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(6000),
        })
        const raw = Buffer.from(await response.arrayBuffer())
        seen.push({ status: response.status, id: JSON.parse(raw.toString('utf8')).task?.id })
        if (drop) return res.destroy()
        await pause(180)
        res.writeHead(response.status, { 'Content-Type': 'application/json' })
        res.write(raw.subarray(0, 10))
        await pause(100)
        res.end(raw.subarray(10))
      } catch {
        res.destroy()
      }
    })
    links.push(proxy)
    await once(proxy.listen(0, '127.0.0.1'), 'listening')
    return `http://127.0.0.1:${tcpPort(proxy)}`
  }
  try {
    const first = await add(true),
      second = await add(false)
    assert.notEqual(first, second)
    await assert.rejects(request(route, input, 201, first), { name: 'TypeError' })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].status, 201)
    assert.ok(seen[0].id)
    const start = Date.now()
    const { task } = await (await request(route, input, 201, second)).json()
    assert.equal(task.id, seen[0].id)
    assert.equal(seen.length, 2)
    assert.deepEqual(seen[1], seen[0])
    console.log(
      'PASS committed POST lost its receipt, switched loopback proxy, same task after',
      Date.now() - start,
      'ms'
    )
    return task
  } finally {
    await Promise.all(
      links.map(
        (proxy) =>
          new Promise((resolve) => {
            proxy.close(resolve)
            proxy.closeAllConnections()
          })
      )
    )
  }
}

export function launchFixture([mode, distro, user, root]: string[] = []) {
  const wsl = mode === '--wsl'
  if (wsl) {
    assert.equal(process.platform, 'win32')
    assert.match(distro, /^[A-Za-z0-9][A-Za-z0-9._-]*$/)
    assert.match(user, /^[a-z][a-z0-9_-]*$/)
    assert.notEqual(user, 'root')
    assert.match(root, /^\/home\/[^\\\r\n]+$/)
  } else assert.equal(mode, undefined)
  const worker = wsl
    ? spawn(
        'wsl.exe',
        [
          '-d',
          distro,
          '--user',
          user,
          '--cd',
          root,
          '--exec',
          '/usr/local/bin/node',
          'backend/scripts/verify-worker.mts',
          '--fixture',
        ],
        { windowsHide: true }
      )
    : spawn(process.execPath, [import.meta.filename, '--fixture'], {
        windowsHide: true,
        env: { ...process.env, ...(process.versions.electron && { ELECTRON_RUN_AS_NODE: '1' }) },
      })
  const done = new Promise((resolve, reject) => {
    worker.once('error', reject)
    worker.once('close', (code) => resolve(code))
  })
  worker.stderr.on('data', (chunk) => {
    if (!chunk.includes(0) && !chunk.toString().includes('ExperimentalWarning')) process.stderr.write(chunk)
  })
  const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]()
  const deadline = AbortSignal.timeout(90000)
  const next = async (event: string) => {
    const item = await Promise.race([
      lines.next(),
      new Promise<never>((_, reject) =>
        deadline.addEventListener('abort', () => reject(Error('worker timeout')), { once: true })
      ),
    ])
    assert.ok(!item.done, 'Worker stopped early')
    const data = JSON.parse(item.value)
    assert.equal(data.event, event)
    return data
  }
  const token = randomBytes(32).toString('base64url')
  worker.stdin.write(`${token}\n`)
  async function close() {
    worker.stdin.end('close\n')
    const timer = setTimeout(() => worker.kill(), 10000)
    try {
      assert.equal(await done, 0)
    } finally {
      clearTimeout(timer)
    }
  }
  return {
    token,
    wsl,
    deadline,
    next,
    close,
    finish: () => worker.stdin.write('finish\n'),
    restart: () => worker.stdin.write('restart\n'),
  }
}

async function check() {
  const { token, wsl, deadline, next, close, finish, restart } = launchFixture(process.argv.slice(2))
  try {
    const auth = `Basic ${Buffer.from(`neko:${token}`).toString('base64')}`
    let origin = ''
    const request = async (route: string, body?: object, status = 200, base = origin) => {
      const result = await fetch(base + route, {
        headers: { Authorization: auth, Connection: 'close', 'Content-Type': 'application/json' },
        signal: AbortSignal.any([deadline, AbortSignal.timeout(12000)]),
        method: body ? 'POST' : 'GET',
        body: JSON.stringify(body),
        redirect: 'error',
      })
      assert.equal(result.status, status, route)
      return result
    }
    const connect = async () => {
      const info = await next('ready')
      assert.equal(info.os, wsl ? 'linux' : process.platform)
      origin = `http://127.0.0.1:${info.port}`
      for (let i = 0; i < 30; i++) {
        try {
          const r = await fetch(`${origin}/api/health`, {
            headers: { Connection: 'close' },
            signal: AbortSignal.timeout(800),
          })
          assert.equal(r.status, 401)
          assert(r.body)
          await r.body.cancel()
          break
        } catch (e) {
          if (i === 29 || (e instanceof Error && 'code' in e && e.code === 'ERR_ASSERTION')) throw e
          await pause(200)
        }
      }
      const health = await (await request('/api/health')).json()
      assert.equal(health.worker, true)
      assert.ok(!JSON.stringify(health).includes(token))
      const html = await (await request('/')).text()
      const bundle = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
      assert.ok(bundle)
      const resource = await request(bundle)
      assert(resource.body)
      await resource.body.cancel()
      return info
    }
    const info = await connect()
    console.log('PASS authenticated UI and API', process.platform, '->', info.os)
    const input = {
      command: 'reply OK',
      title: '工作机断线核对',
      workspacePath: info.workspacePath,
      idempotencyKey: 'once',
      mode: 'single',
      singleAgent: 'fixture',
      approvalPolicy: { plan: 'auto', merge: 'auto' },
    }
    const tasks = '/api/orchestration/tasks'
    const task = await lostReceipt(origin, tasks, input, auth, request)
    const route = `${tasks}/${task.id}`
    const started = await next('started')
    assert.equal(started.calls, 1)
    // Every HTTP connection has been closed. No client polls while the
    // worker finishes the model response, acceptance, and SQLite commit.
    const disconnected = Date.now()
    finish()
    await pause(3000)
    const state = async () => {
      const { task: result } = await (await request(route)).json()
      assert.equal(result.id, task.id)
      assert.equal(result.orchestration.status, 'completed')
      assert.equal(result.orchestration.invocations.length, 1)
      const { ledger } = await (await request(`${route}/ledger`)).json()
      assert.equal(ledger.length, 1)
      assert.equal(ledger[0].invocationId, result.orchestration.invocations[0].id)
      assert.equal(ledger[0].inputTokens, 15)
      assert.equal(ledger[0].outputTokens, 3)
      assert.ok(!JSON.stringify([result, ledger]).includes(token))
      return { id: result.id, updatedAt: result.updatedAt, ledger }
    }
    const first = await state()
    console.log(
      'PASS same task reconnected after',
      Date.now() - disconnected,
      'ms, one call, 15 input and 3 output'
    )
    restart()
    const reopened = await connect()
    assert.equal(reopened.calls, 1)
    assert.equal(reopened.workspacePath, info.workspacePath)
    const changed = await request(tasks, { ...input, command: 'different' }, 409)
    assert.equal((await changed.json()).code, 'IDEMPOTENCY_KEY_REUSED')
    assert.equal((await (await request(tasks, input, 201)).json()).task.id, task.id)
    assert.deepEqual(await state(), first)
    console.log(
      'PASS worker restarted, same task and ledger, no replay',
      createHash('sha256').update(JSON.stringify(first)).digest('hex')
    )
  } finally {
    await close()
  }
}
if (import.meta.main) {
  if (process.argv[2] === '--fixture') await fixture()
  else await check()
}
