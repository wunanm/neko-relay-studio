// Offline integration exercise. The only network destination is the loopback
// TLS receiver. No endpoint from a host configuration is read or contacted.
import assert from 'node:assert/strict'
import { createServer } from 'node:https'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { tcpPort } from '../src/tcpPort.mjs'
import { notifier, installNotifications } from '../src/orchestration/notifications.mjs'

const dir = process.argv[2]
assert(dir && process.env.NODE_EXTRA_CA_CERTS, 'Expected test certificate directory and local CA')
const tls = {
  key: await readFile(join(dir, 'localhost.key')),
  cert: await readFile(join(dir, 'localhost.crt')),
}
const labels: Record<string, string> = {
  awaiting_approval: '计划待审批',
  blocked: '执行已阻塞',
  completed: '已交付',
}
const names = ['feishu', 'wecom', 'dingtalk', 'telegram', 'bark', 'json']
const hosts = ['open.feishu.cn', 'qyapi.weixin.qq.com', 'oapi.dingtalk.com', 'api.telegram.org']
const seen: { key: string; name: string; state: string }[] = [],
  errors: unknown[] = []
let state = 'awaiting_approval'
const taskId = 'private-test-task'
const tag = createHash('sha256').update(taskId).digest('hex').slice(0, 10)
const server = createServer(tls, async (req, res) => {
  try {
    assert.equal(req.method, 'POST')
    assert.equal(req.socket.remoteAddress, '127.0.0.1')
    assert.equal(req.headers['content-type'], 'application/json')
    assert.equal(req.headers.authorization, undefined)
    assert.equal(req.headers.cookie, undefined)
    const key = req.headers['idempotency-key']
    assert(typeof key === 'string')
    assert.match(key, /^[a-f0-9]{64}$/)
    assert(!seen.some((x) => x.key === key))
    assert(req.url)
    const name = req.url.slice(1)
    assert(names.includes(name))
    const chunks = []
    for await (const bytes of req) chunks.push(bytes)
    const body = Buffer.concat(chunks).toString()
    assert.doesNotMatch(body, /private|prompt|config|\.js|credentials|https:|Bearer/)
    const text = `Neko · ${labels[state]} · ${tag}`
    const common = { msgtype: 'text', text: { content: text } }
    const expected: Record<string, object> = {
      feishu: { msg_type: 'text', content: { text } },
      wecom: common,
      dingtalk: common,
      telegram: { chat_id: '-123', text, disable_web_page_preview: true },
      bark: { title: 'Neko', body: text, device_key: 'local-device' },
      json: { task: tag, status: state },
    }
    assert.deepEqual(JSON.parse(body), expected[name])
    seen.push({ key, name, state })
    if (state === 'blocked') {
      if (name === 'feishu') return res.end('{"code":2003}')
      if (name === 'wecom') return res.end('invalid JSON')
      if (name === 'dingtalk') return res.writeHead(503).end('private-error')
      if (name === 'telegram') return res.writeHead(307, { Location: '/forbidden' }).end()
      if (name === 'bark') return res.end(`${' '.repeat(32768)}{"code":200}`)
      return // A hanging receipt must be bounded by the notifier's own timeout.
    }
    await pause(15 + names.indexOf(name) * 5)
    if (name === 'json') return res.writeHead(204).end()
    const replies: Record<string, object> = {
      feishu: { code: 0 },
      wecom: { errcode: 0 },
      dingtalk: { errcode: 0 },
      telegram: { ok: true },
      bark: { code: 200 },
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    const data = JSON.stringify(replies[name])
    res.write(data.slice(0, 3))
    res.end(data.slice(3))
  } catch (error) {
    errors.push(error)
    res.destroy()
  }
})
const scratch = await mkdtemp(join(tmpdir(), 'neko-hooks-'))
try {
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const origin = `https://127.0.0.1:${tcpPort(server)}`
  const destinations = names.map((kind, i) => ({
    kind,
    url: `${hosts[i] ? `https://${hosts[i]}` : origin}/${kind}`,
    ...(kind === 'bark' ? { deviceKey: 'local-device' } : kind === 'telegram' ? { chatId: '-123' } : {}),
  }))
  const env = {
    NEKO_NOTIFICATIONS_ENABLED: '1',
    NEKO_WEBHOOKS: JSON.stringify([...destinations, destinations[0]]),
  }
  const send: typeof fetch = (url, options) => {
    assert(typeof url === 'string' && options)
    const target = new URL(url)
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    assert(destinations.some((t) => t.url === url))
    // The four hosted formats require their production host at configuration
    // time. Remap only the transport address, keeping the request unchanged.
    return fetch(origin + target.pathname, options)
  }
  const task = {
    id: taskId,
    command: 'private prompt',
    orchestration: { status: state, documents: { 'private.js': 'credentials' } },
  }
  for (let pass = 0; pass < 2; pass++) {
    const db = new DatabaseSync(join(scratch, 'events.sqlite'))
    const history = installNotifications(db)
    const hooks = notifier(env, () => history, send)
    try {
      assert.deepEqual(hooks.status().active, names)
      for (state of Object.keys(labels)) {
        task.orchestration.status = state
        hooks.notify(task)
        hooks.notify(task)
        await hooks.drain()
        const recent = hooks.status().recent
        assert(Array.isArray(recent))
        const rows = recent.filter((r) => r.status === state)
        assert.deepEqual(errors, [])
        assert.equal(rows.length, 6)
        assert.deepEqual(rows.map((r) => r.channel).sort(), [...names].sort())
        assert(
          rows.every((r) => r.task === tag && r.delivery === (state === 'blocked' ? 'failed' : 'accepted'))
        )
        assert.doesNotMatch(JSON.stringify(rows), /private|https:|device|prompt|forbidden/)
        if (state === 'blocked') assert(Number(rows.find((r) => r.channel === 'json')?.elapsed) >= 7800)
        if (!pass) console.log(state, JSON.stringify(rows.map((r) => [r.channel, r.delivery, r.elapsed])))
      }
      assert.equal(seen.length, 18)
      assert.equal(new Set(seen.map((r) => r.key)).size, 18)
      assert.equal(hooks.status().recent.length, 18)
    } finally {
      hooks.close()
      db.close()
    }
  }
  console.log(
    'PASS six HTTPS formats, 12 accepted, 6 negative cases, 18 unique deliveries, no redirect or replay after reopening SQLite'
  )
} finally {
  server.closeAllConnections()
  server.close()
  await rm(scratch, { force: true, recursive: true, maxRetries: 3 })
}
