import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { required } from '../required.mts'
import { tcpPort } from '../tcpPort.mts'
import { codexStream } from './drivers/codex/stream.mts'
import { nativeConsole } from './nativeConsole.mts'

// Optional real binary test. Only fixture prompts and a local Responses endpoint.
test('Codex app-server / fresh process resumes a persisted thread', {
  skip: process.env.NEKO_TEST_CODEX !== '1',
  timeout: 180000,
}, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-codex-test-'))
  const home = path.join(root, 'home'),
    workspacePath = path.join(root, 'ws')
  await mkdir(home)
  await mkdir(workspacePath)
  await writeFile(path.join(workspacePath, 'value.mjs'), 'export default 1;')
  await writeFile(
    path.join(workspacePath, 'value.test.mjs'),
    "import value from './value.mjs';import assert from 'node:assert/strict';import test from 'node:test';test('value',()=>assert.equal(value,2));"
  )
  await writeFile(
    path.join(workspacePath, 'fix.mjs'),
    "import fs from 'node:fs';fs.writeFileSync('value.mjs',fs.readFileSync('value.mjs','utf8').replace('1','2'));"
  )
  const requests: { input: { type: string; call_id: string; output: string }[] }[] = []
  const server = createServer(async (req, res) => {
    if (!required(req.url, 'req.url').endsWith('/responses')) {
      res.writeHead(404)
      res.end()
      return
    }
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    const n = requests.length
    const id = `resp_${n}`
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    function send(type: string, values: object) {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...values })}\n\n`)
    }
    send('response.created', { response: { id, status: 'in_progress' } })
    const cmd = { 3: 'node value.test.mjs', 4: 'node fix.mjs', 5: 'node value.test.mjs' }[n]
    const item = cmd
      ? {
          id: `fc_${n}`,
          type: 'function_call',
          call_id: `call_${n}`,
          name: 'exec_command',
          arguments: JSON.stringify({ cmd, login: false, yield_time_ms: 10000 }),
          status: 'completed',
        }
      : {
          id: `msg_${n}`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: `ack-${n}` }],
        }
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', {
      response: {
        id,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      },
    })
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const old = process.env.CODEX_HOME
  t.after(async () => {
    if (old === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = old
    server.closeAllConnections()
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
  })
  process.env.CODEX_HOME = home
  await writeFile(
    path.join(home, 'config.toml'),
    [
      'model_provider = "fixture"',
      'model = "gpt-5"',
      ...(process.platform === 'win32' ? ['[windows]', 'sandbox = "unelevated"'] : []),
      '[model_providers.fixture]',
      'name = "Fixture"',
      `base_url = "http://127.0.0.1:${tcpPort(server)}/v1"`,
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
    ].join('\n')
  )
  const threads: string[] = [],
    events: { kind?: string; status?: string }[] = [],
    rows: { channel: string; text: string }[] = []
  // Account for Windows cold process startup on a contended build machine.
  // The bridge still enforces its own per-process handshake deadline.
  const signal = AbortSignal.timeout(165000)
  const run = (prompt: string, threadId?: string, totals?: import('../contracts.mjs').TokenCount) => {
    const output = nativeConsole({ root: workspacePath, emit: (row) => rows.push(row) })
    return codexStream({
      workspacePath,
      model: 'gpt-5',
      handoffPrompt: prompt,
      signal,
      onDelta() {},
      native: {
        threadId,
        totals,
        output,
        onThread: (id) => threads.push(id),
        onEvent: (e) => events.push(e),
      },
    })
      .catch((error) => {
        t.diagnostic(
          `${threads.length} sessions, ${requests.length} local Responses requests, ${events.length} tool events`
        )
        throw error
      })
      .finally(() => output.close())
  }
  const first = await run('one fixture')
  assert.equal(first?.rawResponse, 'ack-1')
  const second = await run('two fixture', threads[0], first.totals)
  assert.equal(second?.rawResponse, 'ack-2')
  assert.ok(threads[0])
  assert.equal(threads[1], threads[0])
  assert.match(JSON.stringify(requests[1].input), /one fixture/)
  assert.equal(required(second.usage, 'second.usage').input, 10)
  const third = await run('repair fixture', threads[0], second.totals)
  assert.equal(third?.rawResponse, 'ack-6')
  assert.equal(required(third.usage, 'third.usage').input, 40)
  // App-server may append another context item after a tool receipt on a long
  // turn. Require the exact call's result in the immediate follow-up request.
  function receipt(n: number) {
    const items = requests[n].input
    const matches = items.filter(
      (item: { type: string; call_id: string }) =>
        item.type === 'function_call_output' && item.call_id === `call_${n}`
    )
    assert.equal(
      matches.length,
      1,
      `Expected one receipt for call_${n} in ${items.map((i: { type: string }) => i.type).join(', ')}`
    )
    return matches[0].output
  }
  assert.match(receipt(3), /ERR_ASSERTION/)
  assert.match(receipt(5), /# pass 1/)
  assert.equal(
    await readFile(path.join(workspacePath, 'value.mjs'), 'utf8'),
    'export default 2;',
    JSON.stringify(receipt(4)).slice(-340)
  )
  assert.deepEqual(
    events.filter((e) => e.kind === 'test' && e.status !== 'running').map((e) => e.status),
    ['failed', 'completed'],
    JSON.stringify(receipt(5)).slice(-900)
  )
  t.diagnostic(JSON.stringify(events.map(({ kind, status }) => [kind, status])))
  const byChannel = (name: string) => rows.filter((r) => r.channel === name).map((r) => r.text)
  assert.deepEqual(byChannel('message'), ['ack-1', 'ack-2', 'ack-6'])
  assert.deepEqual(
    byChannel('exit').map((text) => text.split(' · ').slice(0, 2).join(' ')),
    ['执行测试 失败', '运行命令 完成', '执行测试 完成']
  )
  assert.deepEqual(
    byChannel('stdout').filter((text) => text.startsWith('# pass ')),
    ['# pass 0', '# pass 1']
  )
  assert.doesNotMatch(JSON.stringify(rows), /ERR_ASSERTION|repair fixture|export default/)
})
