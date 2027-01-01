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

type FixtureRequest = { input: { type: string; call_id: string; output: string }[] }

function decodeReceipt(input: FixtureRequest['input'], id: string) {
  // A long model turn can append other context after this receipt. Its output
  // may itself contain text resembling a status line, so only parse the header.
  const matches = input.filter((item) => item.type === 'function_call_output' && item.call_id === id)
  assert.equal(matches.length, 1, `Expected one receipt for ${id}`)
  const raw = matches[0].output
  assert.equal(typeof raw, 'string')
  const marker = /^Output:[ \t]*\r?(?:\n|$)/m.exec(raw)
  assert(marker, 'Missing process output delimiter')
  const states = raw
    .slice(0, marker.index)
    .split(/\r?\n/)
    .filter((line) => line.startsWith('Process '))
  assert.equal(states.length, 1, 'Expected one process status')
  const state = /^Process (?:running with session ID (\d+)|exited with code (-?\d+))$/.exec(states[0])
  assert(state, 'Unknown process status')
  const value = Number(state[1] ?? state[2])
  assert(Number.isSafeInteger(value))
  return { pending: state[1] !== undefined, value, output: raw.slice(marker.index + marker[0].length) }
}

function repairFlow() {
  const steps = [
    { cmd: 'node value.test.mjs', exit: 1 },
    { cmd: 'node fix.mjs', exit: 0 },
    { cmd: 'node value.test.mjs', exit: 0 },
  ]
  const receipts: string[] = []
  const codes: number[] = []
  let index = 0,
    polls = 0,
    session: number | undefined,
    id = ''
  function next(input: FixtureRequest['input']) {
    assert(index < steps.length, 'Unexpected request after completion')
    if (id) {
      const r = decodeReceipt(input, id)
      receipts[index] += r.output
      if (r.pending) {
        assert(r.value > 0 && (!session || r.value === session), 'Unexpected terminal session')
        assert(polls < 3, 'Missing terminal exit after three polls')
        session = r.value
        id = `poll_${index + 3}_${++polls}`
        return {
          call_id: id,
          name: 'write_stdin',
          arguments: JSON.stringify({ session_id: session, chars: '', yield_time_ms: 10000 }),
        }
      }
      assert.equal(r.value, steps[index].exit, `Unexpected exit code for step ${index + 3}`)
      codes.push(r.value)
      index++
      if (index === steps.length) return
    }
    polls = 0
    session = undefined
    receipts[index] = ''
    id = `call_${index + 3}`
    return {
      call_id: id,
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: steps[index].cmd, login: false, yield_time_ms: 10000 }),
    }
  }
  return { next, codes, receipt: (n: number) => receipts[n - 3] }
}

test('Codex fixture / poll a live session without advancing the repair or trusting process output', () => {
  const packet = (id: string, status: string, body = '') => ({
    type: 'function_call_output',
    call_id: id,
    output: `${status}\r\nOutput:\r\n${body}`,
  })
  const pending = (id: string, n = 42) => packet(id, `Process running with session ID ${n}`)
  const exited = (id: string, n: number, body = '') => packet(id, `Process exited with code ${n}`, body)
  const start = () => {
    const flow = repairFlow()
    assert.equal(flow.next([])?.call_id, 'call_3')
    return flow
  }
  for (const replies of [
    [],
    [exited('other', 1)],
    [exited('call_3', 1), exited('call_3', 1)],
    [exited('call_3', 0)],
    [packet('call_3', 'invalid', 'Process exited with code 1')],
    [packet('call_3', 'Process running with session ID 9\nProcess exited with code 1')],
  ])
    assert.throws(() => start().next(replies))
  const switched = start()
  switched.next([pending('call_3')])
  assert.throws(() => switched.next([pending('poll_3_1', 43)]))
  const missing = start()
  for (const id of ['call_3', 'poll_3_1', 'poll_3_2'])
    assert.equal(missing.next([pending(id)])?.name, 'write_stdin')
  assert.throws(() => missing.next([pending('poll_3_3')]))
  const flow = start()
  const waiting = flow.next([packet('call_3', 'Process running with session ID 42', 'part1')])
  assert(waiting)
  assert.deepEqual(JSON.parse(waiting.arguments), { session_id: 42, chars: '', yield_time_ms: 10000 })
  assert.equal(flow.next([exited(waiting.call_id, 1, 'part2')])?.call_id, 'call_4')
  assert.equal(flow.receipt(3), 'part1part2')
  assert.equal(flow.next([pending('call_4', 11)])?.call_id, 'poll_4_1')
  assert.equal(flow.next([exited('poll_4_1', 0)])?.call_id, 'call_5')
  assert.equal(flow.next([pending('call_5', 99)])?.call_id, 'poll_5_1')
  assert.equal(flow.next([exited('poll_5_1', 0)]), undefined)
  assert.deepEqual(flow.codes, [1, 0, 0])
})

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
  const requests: FixtureRequest[] = []
  const flow = repairFlow()
  let fixtureError: unknown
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
    let tool: ReturnType<typeof flow.next>
    try {
      if (n >= 3 && !fixtureError) tool = flow.next(requests[n - 1].input)
    } catch (error) {
      fixtureError = error
    }
    const item = tool
      ? {
          id: `fc_${n}`,
          type: 'function_call',
          ...tool,
          status: 'completed',
        }
      : {
          id: `msg_${n}`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: fixtureError ? 'fixture-error' : `ack-${Math.min(6, n)}` }],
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
  if (fixtureError) throw fixtureError
  assert.equal(third?.rawResponse, 'ack-6')
  const usage = required(third.usage, 'third.usage')
  const polls = requests.length - 6
  assert(polls >= 0 && polls <= 9)
  assert.equal(usage.input, 40 + polls * 10)
  assert.equal(usage.output, 8 + polls * 2)
  assert.deepEqual(flow.codes, [1, 0, 0])
  const { receipt } = flow
  t.diagnostic(`Three commands, ${polls} empty-input polls, exit codes ${flow.codes.join(',')}`)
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
