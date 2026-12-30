import assert from 'node:assert/strict'
import { runKimi } from './orchestration/drivers/kimi/cli.mts'
import { required } from './required.mts'
import { jsonLines, openStream, outputEvents } from './streams.mts'

const events: {
  textDelta?: unknown
  path?: unknown
  taskId?: unknown
  seq?: number
  status?: string
  type?: string
}[] = []
const stop = new AbortController()
const s = openStream({
  emit: (e) => events.push(e),
  taskId: 't',
  model: 'm',
  phase: 'review',
  signal: stop.signal,
})
const parse = jsonLines(outputEvents('codex', s.delta))
for (const part of [
  'bad\n{"type":"response.output_text.',
  'delta","delta":"你好"}\r\n',
  '{"type":"item.completed","item":{"type":"agent_message","text":"你好"}}\n',
  '{"type":"item.completed","item":{"type":"reasoning","text":"private"}}\n',
  '{"type":"item.started","item":{"type":"command_execution","command":"private"}}\n',
])
  parse(part)
s.delta({ type: 'artifact_touch', path: '../private', action: 'edit' })
const injected = {
  type: 'artifact_touch',
  path: 'src/a.ts',
  action: 'edit',
  additions: 3,
  deletions: 1,
  taskId: 'x',
}
s.delta(injected)
s.finish('你好')
s.delta({ type: 'message_delta', textDelta: 'private' })
assert.equal(events.filter((x) => x.textDelta).length, 1)
assert.equal(events.filter((x) => x.path).length, 2)
assert.ok(events.every((e, i) => e.taskId === 't' && e.seq === i + 1))
assert.doesNotMatch(JSON.stringify(events), /private/)
const cat: unknown[] = []
const agy = outputEvents('neko', (e: { textDelta?: unknown }) => cat.push(e.textDelta))
for (const step_type of ['user_input', 'thinking', 'agent_response'])
  agy({ event: 'step_update', step_update: { step_type, text_delta: step_type } })
assert.deepEqual(cat, ['agent_response'])
const dsh: unknown[] = []
const harness = outputEvents('dsh', (e: { textDelta?: unknown }) => dsh.push(e.textDelta))
harness({ type: 'thinking', text: 'private' })
harness({ type: 'text', text: '一' })
harness({ type: 'text', text: '二' })
harness({ type: 'final', text: '一二' })
assert.deepEqual(dsh, ['一', '二'])
const cancel = openStream({
  taskId: 'cancel',
  model: 'test',
  phase: 'chat',
  emit: (e) => events.push(e),
  signal: stop.signal,
})
stop.abort()
cancel.delta({ type: 'message_delta', textDelta: 'late' })
cancel.fail()
assert.equal(required(events.at(-1), 'at').status, 'cancelled')
assert.equal(required(events.at(-2), 'at').type, 'stream_start')
console.log('PASS stream framing, summary isolation, safe artifact metadata, deduplication and abort')

const previousFetch = globalThis.fetch
const env = { ...process.env }
try {
  process.env.MOONSHOT_API_KEY = 'fixture'
  process.env.KIMI_MODEL = 'test'
  const data = `${[
    { choices: [{ delta: { reasoning_content: 'private' } }] },
    { choices: [{ delta: { content: '你' } }] },
    { choices: [{ delta: { content: '好' } }] },
    { usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 7 } } },
  ]
    .map((v) => `data: ${JSON.stringify(v)}\r\n\r\n`)
    .join('')}data: [DONE]\n\n`
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const byte of new TextEncoder().encode(data)) controller.enqueue(Uint8Array.of(byte))
          controller.close()
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    )
  const parts: unknown[] = []
  const reply = await runKimi({
    handoffPrompt: 'test',
    signal: new AbortController().signal,
    onDelta: (event: { textDelta: unknown }) => parts.push(event.textDelta),
  })
  assert.deepEqual(parts, ['你', '好'])
  assert.deepEqual(reply, { rawResponse: '你好', usage: { input: 10, output: 2, cached: 7 } })
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'),
    { join } = await import('node:path')
  const tmp = await mkdtemp(join(tmpdir(), 'kimi-image-'))
  try {
    const file = join(tmp, 'fixture.png')
    const bytes =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
    await writeFile(file, Buffer.from(bytes, 'base64'))
    process.env.KIMI_MODEL = 'kimi-k2.5'
    globalThis.fetch = async (_url, options) => {
      const body = required(options, 'options').body
      assert(typeof body === 'string')
      const content = JSON.parse(body).messages[0].content
      assert.equal(content[0].text, 'read')
      assert.equal(content[1].image_url.url, `data:image/png;base64,${bytes}`)
      return Response.json({ choices: [{ message: { content: 'ok' } }] })
    }
    assert.equal(
      (await runKimi({ handoffPrompt: 'read', signal: new AbortController().signal, images: [file] }))
        .rawResponse,
      'ok'
    )
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
  console.log('PASS Kimi vision payload using simulated API')
  console.log('PASS Kimi fragmented UTF-8 SSE, usage and public reply only')
} finally {
  globalThis.fetch = previousFetch
  for (const key of ['MOONSHOT_API_KEY', 'KIMI_MODEL']) {
    if (env[key] === undefined) delete process.env[key]
    else process.env[key] = env[key]
  }
}
