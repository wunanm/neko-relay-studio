import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { required } from '../required.mts'
import { agyEvents } from './drivers/antigravity/cli.mts'
import { nativeEvent } from './drivers/codex/stream.mts'
import { appendTerminal, nativeConsole, publicPath } from './nativeConsole.mts'

const create = (structured = false) => {
  const rows: { seq: number; channel: string; text: string; at: string }[] = []
  return { rows, output: nativeConsole({ root: process.cwd(), structured, emit: (r) => rows.push(r) }) }
}
test('terminal / split public messages, split credential, source, control and structured exclusion', () => {
  const { rows, output } = create()
  for (const part of [
    '现在开始',
    '跑测试。\n',
    'API_',
    'KEY=do-not-show\n',
    '\x60\x60\x60js\nhidden\n\x60\x60\x60\n',
    '\x1b[2Jhidden\n',
    '{"code":"hidden"}\n',
    'hidden',
  ])
    output.message(part)
  output.close()
  const text = rows.map((r) => r.text).join('\n')
  assert.match(text, /现在开始跑测试/)
  assert.doesNotMatch(text, /hidden|do-not-show/)
  const second = create(true)
  second.output.message('hidden\n')
  second.output.close()
  assert(!second.rows.some((r) => r.channel === 'message'))
  for (const p of ['../etc', './.env', 'creds/.aws/private', '../file', 'C:\\Users\\x\\secret'])
    assert(!publicPath(process.cwd(), p))
  assert.equal(publicPath(process.cwd(), path.resolve('src/a.mjs')), 'src/a.mjs')
})
test('terminal / test file listing is not test execution', () => {
  const classify = (command: string) =>
    required(nativeEvent({ type: 'commandExecution', command }, process.cwd(), false), 'nativeEvent').kind
  assert.equal(classify("Get-ChildItem 'example.test.cjs'"), 'list')
  assert.equal(classify('node --test example.test.cjs'), 'test')
  assert.equal(classify('node value.test.mjs'), 'test')
  assert.equal(classify('powershell.exe -Command "node .\\test\\one.spec.cjs"'), 'test')
  assert.equal(classify('node fix.mjs value.test.mjs'), 'command')
  assert.equal(classify('Get-Content test.js'), 'read')
  const { output, rows } = create()
  const item = {
    id: 'command',
    type: 'commandExecution',
    command: 'Get-Content hidden;Get-ChildItem *.test.cjs',
  }
  assert.equal(classify(item.command), 'command')
  const event = nativeEvent(item, process.cwd(), false)
  assert(event)
  output.command(item, event, false)
  assert.equal(rows[0].text, '组合命令 · Get-Content / Get-ChildItem')
})
test('terminal / concurrent command streams, test totals and exit code without arbitrary stdout', () => {
  const { rows, output } = create()
  const item = { type: 'commandExecution', id: 'one', command: 'node --test password=hidden' }
  const run = { kind: 'test' },
    read = { kind: 'read' },
    other = { ...item, id: 'two' }
  output.command(item, run, false)
  output.command(other, read, false)
  output.delta('one', 'TAP version 13\n# pa')
  output.delta('two', '# pass 999\n')
  output.delta('one', 'ss 22\r\nfile output hidden\n# fail 0')
  output.command({ ...item, exitCode: 0, aggregatedOutput: '# pass 22' }, run, true)
  output.command({ ...other, exitCode: 1, aggregatedOutput: 'hidden' }, { ...read, status: 'failed' }, true)
  output.delta('one', '# fail 8\n')
  output.close()
  assert.deepEqual(
    rows.filter((r) => r.channel === 'stdout').map((r) => r.text),
    ['TAP version 13', '# pass 22', '# fail 0']
  )
  assert.match(JSON.stringify(rows), /退出码 1/)
  assert.doesNotMatch(JSON.stringify(rows), /hidden|999/)
})
test('terminal / agy emits response only, no thinking, input, tokens or result replay', () => {
  const { rows, output } = create()
  const parse = agyEvents({ output, onEvent() {} })
  for (const step_type of ['thinking', 'user_input', 'agent_response'])
    parse({ event: 'step_update', step_update: { step_type, text_delta: `${step_type}\n` } })
  parse({ event: 'result', result: { response: 'agent_response' } })
  output.close()
  assert.deepEqual(
    rows.filter((r) => r.channel === 'message').map((r) => r.text),
    ['agent_response']
  )
})
test('terminal / output bounded and closed callbacks ignored, function arguments never exposed', () => {
  const { rows, output } = create()
  output.tool('rename_file', true, { file: 'lib/a.js', to: 'src/a.js', output: 'hidden', bytes: 40 })
  for (let i = 0; i < 500; i++) output.message('ok\n')
  output.close()
  output.message('late\n')
  output.close()
  assert.equal(rows.filter((r) => r.channel === 'message').length, 500)
  assert.equal(rows.filter((r) => r.channel === 'stream').length, 3)
  assert.equal(rows.length, 504)
  const tail: typeof rows = []
  for (const row of rows) appendTerminal(tail, row)
  assert.equal(tail.length, 64)
  assert.equal(tail[0].seq, 441)
  assert.equal(required(tail.at(-1), 'at').seq, 504)
  assert.match(rows[0].text, /src\/a\.js/)
  assert.doesNotMatch(JSON.stringify(rows), /hidden|late/)
  assert(rows.every((r, i) => r.seq === i + 1))
})

test('terminal / six virtual hours of interleaved calls keep recent complete output per member', () => {
  const lanes: { seq: number; agent: number; text: string; at: string }[][] = Array.from(
    { length: 12 },
    () => []
  )
  for (let seq = 1; seq <= 21600; seq++) {
    for (const [agent, lane] of lanes.entries()) {
      const row = {
        seq,
        agent,
        text: 'x'.repeat(agent % 2 ? 280 : 20),
        at: new Date(seq * 1000).toISOString(),
      }
      appendTerminal(lane, row)
    }
  }
  for (const [agent, rows] of lanes.entries()) {
    assert.equal(rows.length, agent % 2 ? 21 : 64)
    assert.equal(required(rows.at(-1), 'at').seq, 21600)
    assert(rows.every((r, i) => r.agent === agent && r.seq === 21601 - rows.length + i))
    assert(rows.reduce((total, r) => total + r.text.length, 0) <= 6144)
  }
})
