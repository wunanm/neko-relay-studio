// Exercise the actual CLI parsers and process lifecycle against a fixed local
// responder. Run only in a fresh Linux network namespace with loopback up.
import { tcpPort } from '../src/tcpPort.mts'
import { networkInterfaces, tmpdir } from 'node:os'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { externalCliAgents } from '../src/orchestration/externalCli.mts'
import { command } from '../src/orchestration/projectProcess.mts'

assert.equal(process.platform, 'linux')
const interfaces = Object.values(networkInterfaces()).flatMap((rows) => rows ?? [])
assert.ok(
  interfaces.some((i) => i.address === '127.0.0.1') && interfaces.every((i) => i.internal),
  'requires loopback only'
)
assert.ok(process.env.NEKO_TEST_CLAUDE && process.env.NEKO_TEST_OPENCODE)
const root = await mkdtemp(join(tmpdir(), 'neko-actual-cli-'))
const model = 'claude-sonnet-4-6'
const sample = 'neko-local-reply'
const seen: { model: string; tools: number; fixture: boolean }[] = []
let cancel: AbortController | undefined
const server = createServer(async (req, res) => {
  const parts = []
  for await (const part of req) parts.push(part)
  if (!/^\/v1\/messages(?:\?|$)/.test(req.url ?? '') || req.method !== 'POST') {
    res.writeHead(404)
    res.end()
    return
  }
  const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
  seen.push({
    model: body.model,
    tools: body.tools?.length ?? 0,
    fixture: JSON.stringify(body.messages).includes('offline fixture'),
  })
  if (cancel) {
    cancel.abort()
    return
  }
  const usage = {
    input_tokens: 10,
    output_tokens: 5,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  }
  const message = {
    id: 'msg_local',
    type: 'message',
    role: 'assistant',
    model: body.model,
    stop_reason: 'end_turn',
    stop_sequence: null,
    content: [{ type: 'text', text: sample }],
    usage,
  }
  if (!body.stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(message))
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const event = (type: string, content = {}) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...content })}\n\n`)
  event('message_start', {
    message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } },
  })
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: sample } })
  event('content_block_stop', { index: 0 })
  event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage })
  event('message_stop')
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const local = `http://127.0.0.1:${tcpPort(server)}`
const env = {
  HOME: root,
  XDG_DATA_HOME: join(root, 'data'),
  PATH: '/usr/local/bin:/usr/bin:/bin',
  NEKO_CLAUDE_ENABLED: '1',
  NEKO_OPENCODE_ENABLED: '1',
  NEKO_CLAUDE_EXECUTABLE: process.env.NEKO_TEST_CLAUDE,
  NEKO_OPENCODE_EXECUTABLE: process.env.NEKO_TEST_OPENCODE,
  NEKO_CLAUDE_MODEL: model,
  NEKO_OPENCODE_MODEL: `anthropic/${model}`,
}
let configured = false
async function invoke(exe: string, args: string[], opts: Parameters<typeof command>[2]) {
  assert(opts.env)
  // Redirect only the test transport. No arguments, parser or process callbacks are mocked.
  if (configured && exe === env.NEKO_CLAUDE_EXECUTABLE)
    Object.assign(opts.env, { ANTHROPIC_BASE_URL: local, ANTHROPIC_API_KEY: 'fixture-dummy' })
  if (configured && exe === env.NEKO_OPENCODE_EXECUTABLE) {
    assert(opts.env.OPENCODE_CONFIG_CONTENT)
    const settings = JSON.parse(opts.env.OPENCODE_CONFIG_CONTENT)
    settings.provider = { anthropic: { options: { baseURL: `${local}/v1` } } }
    opts.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(settings)
  }
  const data = await command(exe, args, opts)
  if (args.includes('-p') || (args[0] === 'run' && !args.includes('--help'))) {
    console.log(
      'CLI exit',
      data.exitCode,
      'output bytes',
      data.stdout.length,
      'stderr bytes',
      data.stderr.length
    )
  }
  return data
}
try {
  for (const agent of externalCliAgents(env, invoke)) {
    assert(agent)
    const health = await agent.prepare()
    console.log('Empty profile', agent.agentId, health.status, health.reason)
    assert.equal(health.reason, 'CLI_LOGIN_REQUIRED')
  }
  const credentials = join(env.XDG_DATA_HOME, 'opencode')
  await mkdir(credentials, { recursive: true })
  await writeFile(
    join(credentials, 'auth.json'),
    JSON.stringify({ anthropic: { type: 'api', key: 'fixture-dummy' } }),
    { flag: 'wx', mode: 0o600 }
  )
  configured = true
  for (let i = 0; i < 2; i++) {
    const agent = externalCliAgents(env, invoke)[i]
    assert(agent)
    const health = await agent.prepare()
    console.log('Fixture profile', agent.agentId, health.status, health.reason)
    assert.equal(health.status, 'available')
    const count: number = seen.length
    const job = { prompt: 'offline fixture', timeoutMs: 35000, bindAccount: () => true }
    const result = await agent.run(job)
    const reason = 'reason' in result ? result.reason : undefined
    assert('summary' in result && 'usage' in result, reason)
    console.log('Receipt', agent.agentId, result.status, reason, result.usage, seen.slice(count))
    assert.equal(result.summary, sample)
    assert.equal(result.usage?.output, 5)
    assert.equal(seen.length, count + 1)
    assert.deepEqual(seen.at(-1), { model, tools: 0, fixture: true })
    const restored = externalCliAgents(env, invoke)[i]
    assert(restored)
    assert.equal((await restored.prepare()).status, 'available')
    assert.equal(seen.length, count + 1)
    cancel = new AbortController()
    const stopped = await restored.run({ ...job, signal: cancel.signal })
    cancel = undefined
    assert.deepEqual(stopped, { status: 'unknown', reason: 'CLI_INTERRUPTED', cliExited: true })
    assert.equal(seen.length, count + 2)
    console.log('PASS', agent.agentId, 'reopen, no automatic replay, in-flight stop and exit receipt')
  }
} finally {
  server.closeAllConnections()
  server.close()
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
