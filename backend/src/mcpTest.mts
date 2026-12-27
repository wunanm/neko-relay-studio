import { tcpPort } from './tcpPort.mts'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRelayServer } from './server.mts'

const root = await mkdtemp(path.join(os.tmpdir(), 'neko48-'))
const dataFile = path.join(root, 'tasks.json')
const start = () => createRelayServer({ port: 0, dataFile, projectRoot: root })
let calls = 0,
  closed = 0,
  ready = 0,
  server: Awaited<ReturnType<typeof start>> | undefined,
  offline = false
const slow = Promise.withResolvers()
const peer = createServer(async (req, res) => {
  if (req.method === 'DELETE') {
    closed++
    res.writeHead(204).end()
    return
  }
  let input = ''
  for await (const chunk of req) input += chunk
  const { id, method, params } = JSON.parse(input)
  if (req.url === '/redirect') {
    res.writeHead(307, { location: '/mcp' }).end()
    return
  }
  const reply = (result: unknown) => {
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ id, jsonrpc: '2.0', result }))
  }
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, '2025-11-25')
    res.setHeader('Mcp-Session-Id', 'session-test')
    return reply({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'sample', version: '1' },
    })
  }
  assert.equal(req.headers['mcp-session-id'], 'session-test')
  assert.equal(req.headers['mcp-protocol-version'], '2025-06-18')
  if (method === 'notifications/initialized') {
    ready++
    res.writeHead(202).end()
    return
  }
  if (method === 'ping') return offline ? res.writeHead(404).end() : reply({})
  if (method === 'tools/list') {
    assert.ok(ready)
    const tool = {
      name: params.cursor ? 'wait' : 'echo',
      inputSchema: { type: 'object', required: ['message'] },
    }
    return reply({ tools: [tool], nextCursor: params.cursor ? undefined : 'more' })
  }
  assert.equal(method, 'tools/call')
  calls++
  if (params.name === 'wait') {
    slow.resolve(undefined)
    return
  }
  if (params.arguments.message === 'error')
    return reply({ isError: true, content: [{ type: 'text', text: 'failed' }] })
  res.setHeader('Content-Type', 'text/event-stream')
  res.write('data: {"jsonrpc":"2.0","method":"notifications/message"}\r\n\r\n')
  const msg = JSON.stringify({
    jsonrpc: '2.0',
    id,
    result: { content: [{ type: 'text', text: params.arguments.message }] },
  })
  res.write(`data: ${msg.slice(0, 8)}`)
  res.end(`${msg.slice(8)}\n\n`)
})
await new Promise((r) => peer.listen(0, '127.0.0.1', () => r(undefined)))
const url = `http://127.0.0.1:${tcpPort(peer)}/mcp`
let id: string, connection: string
async function api(op: string, opts = {}, expected = 200, headers = {}) {
  assert(server)
  const res = await fetch(`http://127.0.0.1:${tcpPort(server)}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ id, connection, op, ...opts }),
  })
  const data = await res.json()
  assert.equal(res.status, expected, JSON.stringify(data))
  return data
}
const run = { tool: 'echo', confirm: true, args: { message: '测试私密内容' } }
try {
  server = await start()
  await api('list', {}, 403, { Origin: 'https://example.org' })
  await api('list', {}, 415, { 'Content-Type': 'text/plain' })
  for (const bad of [
    'http://example.org:8000/mcp',
    `${url}?token=x`,
    url.replace('127.', 'a:b@127.'),
    'file:///test',
  ])
    await api('add', { name: 'bad', url: bad }, 422)
  id = (await api('add', { name: '示例', url })).servers[0].id
  await api('add', { name: '重复', url }, 400)
  await api('call', run, 409)
  const service = (await api('connect')).servers[0]
  connection = service.connection
  assert.deepEqual(
    service.tools.map((t: { name: string }) => t.name),
    ['echo', 'wait']
  )
  await api('call', run, 403)
  await api('grant', { tool: 'echo' })
  await api('call', { ...run, tool: 'wait' }, 403)
  await api('call', { ...run, confirm: false }, 400)
  await api('call', { ...run, args: {} }, 400)
  assert.equal(calls, 0)
  assert.equal((await api('call', run)).result.text, run.args.message)
  assert.equal((await api('call', { ...run, args: { message: 'error' } })).history[0].status, '失败')
  await api('revoke', { tool: 'echo' })
  await api('call', run, 403)
  await api('grant', { tool: 'wait' })
  const pending = api('call', { ...run, tool: 'wait' }, 409)
  await Promise.race([
    slow.promise,
    new Promise((_, reject) => setTimeout(() => reject(Error('timeout')), 5000).unref()),
  ])
  await api('disable')
  await pending
  assert.equal((await api('list')).history[0].status, '取消')
  await api('call', run, 409)
  const fresh = (await api('connect')).servers[0]
  assert.deepEqual(fresh.grants, [])
  await api('grant', { tool: 'echo' }, 409)
  connection = fresh.connection
  await api('grant', { tool: 'echo' })
  assert.equal((await api('refresh')).servers[0].status, 'online')
  offline = true
  assert.equal((await api('refresh')).servers[0].status, 'offline')
  await api('call', run, 409)
  offline = false
  await api('edit', { url: url.replace('/mcp', '/redirect'), name: '改名' })
  await api('connect', {}, 422)
  await server.shutdown()
  server = await start()
  const saved = await api('list')
  assert.equal(saved.servers[0].status, 'offline')
  assert.equal(saved.history.length, 3)
  const restored = (await api('rollback')).servers[0]
  assert.equal(restored.url, url)
  assert.ok(restored.pin.hash)
  await api('edit', { url: url.replace('/mcp', '/v2'), name: '升级' })
  const changed = (await api('connect')).servers[0]
  connection = changed.connection
  assert.equal(changed.changed, true)
  await api('grant', { tool: 'echo' }, 409)
  await api('trust', { hash: 'stale' }, 409)
  await api('trust', { hash: changed.manifest.hash })
  await api('grant', { tool: 'echo' })
  assert.deepEqual((await api('rollback')).servers[0].grants, [])
  assert.ok(closed >= 2)
  await assert.rejects(readFile(`${dataFile}.mcp.json`), { code: 'ENOENT' })
  assert.doesNotMatch(
    await readFile(path.join(path.dirname(dataFile), 'local-settings.sqlite'), 'utf8'),
    /测试私密内容|session-test/
  )
  assert.equal((await api('remove')).servers.length, 0)
  assert.equal(calls, 3)
  console.log(
    'PASS MCP handshake, sessions, SSE, pages, permission, abort, persistence, redaction and redirect rejection'
  )
} finally {
  await server?.shutdown()
  peer.closeAllConnections()
  peer.close()
  await rm(root, { recursive: true, force: true })
}
