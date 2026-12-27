import { required } from '../required.mts'
import { tcpPort } from '../tcpPort.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import path from 'node:path'
import { startWorker, workerAddress } from '../headless.mts'
import { installNotifications, notifier, destinations } from './notifications.mts'

test('worker / reject non-loopback and arbitrary overlay interfaces; require a host key', async () => {
  for (const addr of ['0.0.0.0', '192.168.1.1', '100.94.0.1']) {
    assert.throws(() => workerAddress({ NEKO_WORKER_ADDRESS: addr }, {}), /Tailscale/)
  }
  const env = { NEKO_WORKER_ADDRESS: '100.94.0.2', NEKO_WORKER_DNS: 'neko.example.ts.net' }
  assert.equal(
    workerAddress(env, { tailscale0: [{ address: '100.94.0.2', internal: false }] }).dns,
    env.NEKO_WORKER_DNS
  )
  await assert.rejects(startWorker({ env: {} }), /NEKO_WORKER_TOKEN/)
})
test('worker / close the client, finish on the same worker, reconnect and restart without issuing a new call', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-worker-'))
  const workspacePath = path.join(dir, '工作 区')
  await mkdir(workspacePath)
  const env = { NEKO_WORKER_TOKEN: 'abcdef0123456789'.repeat(2), NEKO_WORKER_PORT: '0' }
  let count = 0
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers()
  const start = () =>
    startWorker({
      env,
      dataDir: path.join(dir, 'data'),
      orchestration: {
        checks: { delivery: (prompt: string, out: string) => prompt === 'answer OK' && out === 'OK' },
        localAgents: [
          {
            agentId: 'demo',
            providerId: 'local',
            modelId: 'demo',
            health: { status: 'available' },
            capabilities: { tags: ['text'] },
            async run() {
              count++
              ready.resolve(undefined)
              await release.promise
              return { status: 'succeeded', summary: 'OK', usage: { input: 2, output: 1 } }
            },
          },
        ],
      },
    })
  let server = await start()
  t.after(async () => {
    release.resolve(undefined)
    await server.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const origin = () => `http://127.0.0.1:${tcpPort(server)}`
  const auth = `Basic ${Buffer.from(`neko:${env.NEKO_WORKER_TOKEN}`).toString('base64')}`
  const req = async (url: string, body?: unknown, status = 200) => {
    const res = await fetch(`${origin()}/api/${url}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: auth, 'Content-Type': 'application/json', Connection: 'close' },
      body: JSON.stringify(body),
    })
    const parsed = await res.json()
    assert.equal(res.status, status, JSON.stringify(parsed).slice(0, 320))
    return parsed
  }
  assert.equal((await fetch(`${origin()}/api/health`)).status, 401)
  assert.equal(
    (
      await fetch(`${origin()}/api/health`, {
        headers: { authorization: auth, origin: 'https://other.invalid' },
      })
    ).status,
    403
  )
  assert.equal((await req('health')).worker, true)
  await req('fs/pick-directory', {}, 403)
  await req('orchestration/tasks/test/git', { action: 'preview' }, 403)
  const input = {
    idempotencyKey: 'new',
    command: 'answer OK',
    workspacePath,
    title: 'work',
    mode: 'single',
    singleAgent: 'demo',
    approvalPolicy: { plan: 'auto', merge: 'auto' },
  }
  const { task } = await req('orchestration/tasks', input, 201)
  const url = `orchestration/tasks/${task.id}`
  await Promise.race([ready.promise, pause(4000)])
  assert.equal(count, 1)
  release.resolve(undefined)
  await pause(350)
  let result:
    | { orchestration: { status: string; evidence: object[]; invocations: { id: string }[] } }
    | undefined
  for (let i = 0; i < 80; i++) {
    result = (await req(url)).task
    if (required(result, 'result').orchestration.status === 'completed') break
    await pause(50)
  }
  assert.equal(
    required(result, 'result').orchestration.status,
    'completed',
    JSON.stringify(required(result, 'result').orchestration.evidence)
  )
  const before = await req(`${url}/ledger`)
  assert.equal(before.ledger.length, 1)
  await server.shutdown()
  server = await start()
  const again = (await req(url)).task
  assert.equal(
    again.orchestration.invocations[0].id,
    required(result, 'result').orchestration.invocations[0].id
  )
  assert.deepEqual(await req(`${url}/ledger`), before)
  assert.equal(count, 1)
})

test('notifications / six formats, status only, reject redirects, deduplicate after restart and isolate failures', async () => {
  const db = new DatabaseSync(':memory:')
  const configs = ['feishu', 'wecom', 'dingtalk', 'telegram', 'bark', 'json'].map((kind, i) => ({
    kind,
    url:
      'https://' +
      [
        'open.feishu.cn',
        'qyapi.weixin.qq.com',
        'oapi.dingtalk.com',
        'api.telegram.org',
        'push.invalid',
        'callback.invalid',
      ][i] +
      '/mock',
    ...(kind === 'telegram' && { chatId: '-123' }),
    ...(kind === 'bark' && { deviceKey: 'device' }),
  }))
  const env = {
    NEKO_NOTIFICATIONS_ENABLED: '1',
    NEKO_WEBHOOKS: JSON.stringify([
      ...configs,
      configs[0],
      null,
      { kind: 'json', url: 'not a URL' },
      { kind: 'json', url: 'http://invalid' },
    ]),
  }
  assert.equal(destinations({ ...env, NEKO_NOTIFICATIONS_ENABLED: '0' }).length, 0)
  assert.equal(destinations(env).length, 6)
  const seen: unknown[] = []
  const mock = async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, 'error')
    assert(typeof options.body === 'string')
    assert.doesNotMatch(options.body, /private|code\.js|real-id|prompt/)
    seen.push(new Headers(options.headers).get('Idempotency-Key'))
    if (url.includes('callback')) throw Error('error with private URL')
    return Response.json({ code: url.includes('push') ? 200 : 0, errcode: 0, ok: true })
  }
  const task = {
    id: 'real-id',
    command: 'private prompt',
    orchestration: { status: 'awaiting_approval', documents: { 'code.js': 'private' } },
  }
  for (let i = 0; i < 2; i++) {
    const history = installNotifications(db),
      hooks = notifier(env, () => history, mock)
    hooks.notify(task)
    hooks.notify(task)
    await hooks.drain()
    const rows = hooks.status().recent
    assert.equal(rows.length, 6)
    assert.equal(rows.filter((r) => r.delivery === 'accepted').length, 5)
    assert.equal(rows.filter((r) => r.delivery === 'failed').length, 1)
    assert.ok(rows.every((r) => typeof r.elapsed === 'number' && r.elapsed >= 0))
    assert.doesNotMatch(JSON.stringify(rows), /private|mock|code\.js/)
    hooks.close()
  }
  assert.equal(new Set(seen).size, 6)
  assert.equal(seen.length, 6)
  db.close()
})
