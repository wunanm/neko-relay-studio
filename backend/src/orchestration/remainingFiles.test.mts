import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { JobState, StepSpec } from '../contracts.mjs'
import { quote } from './ledger.mts'
import { toolExchange, toolTurn } from './toolExchange.mts'

const src = 'compute.ts',
  unit = 'compute.test.ts'
function proposal({
  ack = src,
  action = 'write_file',
  fresh = true,
  shared = false,
  repair = false,
  mcp = false,
  left = 2,
} = {}) {
  const messages = [
    { role: 'user', content: 'implement and test' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c', type: 'function', function: { name: action, arguments: JSON.stringify({ path: src }) } },
      ],
    },
    { role: 'tool', tool_call_id: 'c', content: JSON.stringify({ saved: ack, bytes: 15 }) },
  ]
  const state = {
    planning: { native: true, conversationExecution: true, mcp },
    project: {
      files: [src, unit],
      baseline: { [src]: 'old', [unit]: fresh ? null : 'old' },
      shared: shared ? [{}] : [],
    },
    functionHistory: { n: { key: 'active', messages } },
    nodeStates: { n: { repairRound: repair ? 1 : 0 } },
    policy: { budgets: { maxCalls: left + 2 } },
    invocations: [{ id: 'one' }, { id: 'two' }],
  } as unknown as JobState
  return toolExchange(state, { id: 'n', writeScope: [src, unit] } as StepSpec, 'work', 'active')
}
test('a confirmed save can focus the last new deliverable even after an interrupted repair', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-multi-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(path.join(root, src), 'original edit')
  const exchange = proposal({ repair: true })
  const names = exchange.tools.map((x) => x.function.name)
  assert(names.includes('submit_file'))
  assert(!names.includes('write_file'))
  assert(names.includes('read_file'))
  assert.match(exchange.messages[0].content, /compute\.test\.ts/)
  const req = {
    exchange,
    signal: new AbortController().signal,
    native: { workspacePath: root, onThread() {}, onEvent() {} },
    toolContext: { assigned: [src, unit], policy: { includeOutputs: [], protectedPaths: [] } },
    quote: quote(JSON.stringify(exchange), { maxCost: { amount: 1, currency: 'CNY' } }),
  }
  const submit = (file: string) =>
    toolTurn(
      async () => ({
        toolCalls: [
          {
            id: 'new',
            type: 'function',
            function: {
              name: 'submit_file',
              arguments: JSON.stringify({ path: file, content: 'export {}' }),
            },
          },
        ],
      }),
      req
    )
  assert.equal((await submit(src)).continueTools, true)
  assert.equal(await readFile(path.join(root, src), 'utf8'), 'original edit')
  const done = await submit(unit)
  assert.equal(done.status, 'succeeded')
  assert(!done.continueTools)
  assert.equal(await readFile(path.join(root, unit), 'utf8'), 'export {}')
})
test('wrong or forged saves, shared files, MCP and existing siblings retain normal editing', () => {
  for (const option of [
    { ack: 'other.ts' },
    { action: 'read_file' },
    { shared: true },
    { mcp: true },
    { fresh: false },
  ]) {
    const names = proposal(option).tools.map((t) => t.function.name)
    assert(!names.includes('submit_file'))
    assert(names.includes('write_file'))
  }
})

test('partial changes keep editing available and a build retains every assigned input', () => {
  for (const action of ['replace', 'insert_edge', 'write_file']) {
    const turn = proposal({ action, left: 4 })
    const names = turn.tools.map((t) => t.function.name)
    assert(names.includes('replace') && names.includes('build') && names.includes('write_file'))
    assert(names.includes('submit_file'))
    for (const tool of turn.tools.filter((t) =>
      ['replace', 'write_file', 'submit_file'].includes(t.function.name)
    )) {
      const spec = JSON.parse(JSON.stringify(tool.function.parameters))
      assert.deepEqual(spec.properties.path.enum, tool.function.name === 'submit_file' ? [unit] : [src, unit])
    }
  }
})
