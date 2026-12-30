import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readProgress, recoveryHint } from './readProgress.mts'
import { stateFixture, stepFixture } from './sparseFixture.mts'
import { toolExchange } from './toolExchange.mts'

type History = Parameters<typeof readProgress>[0]
function pair(id: string, arg = 'a', reply = 'snippet', name = 'read_file'): History {
  return [
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify({ path: arg }) } }],
    },
    { role: 'tool', tool_call_id: id, content: JSON.stringify({ text: reply }) },
  ]
}
const user = { role: 'user', content: 'contract' }
const duplicate = [user, ...pair('old'), ...pair('new')]
test('only matching completed reads across round boundaries count', () => {
  assert.equal(readProgress(duplicate).stalled, true)
  for (const tail of [
    pair('b', 'b'),
    pair('b', 'a', 'changed'),
    pair('b', 'a', 'snippet', 'search'),
    pair('b', 'a', 'snippet', 'replace'),
    pair('b').slice(0, 1),
    [user, ...pair('b')],
    [pair('b')[0], pair('c')[1]],
  ])
    assert.equal(readProgress([...pair('a'), ...tail]).stalled, false)
})
test('bounded detection handles alternating reads and resets at a successful edit', () => {
  const a = pair('a'),
    b = pair('b', 'b')
  assert(readProgress([...a, ...b, ...pair('c')]).stalled)
  assert(!readProgress([...a, ...pair('s', 'a', 'ok', 'replace'), ...pair('c')]).stalled)
  assert(!readProgress([...a, ...b, ...b, ...b, ...pair('c')]).stalled)
})
test('repair and multi-file delivery reserve a round without inventing a save', () => {
  const p = readProgress(duplicate)
  assert.match(recoveryHint(p, 5, 3, false), /预留一轮/)
  assert.match(recoveryHint(p, 2, 1, true), /失败位置/)
  assert.equal(recoveryHint(p, Infinity, 3, true), '')
})
function exchange(messages: History, direct = true, repairRound = 0) {
  const state = stateFixture({
    planning: { native: true, conversationExecution: direct },
    project: { baseline: { a: '1', b: '2' }, files: ['a', 'b'] },
    functionHistory: { n: { key: 'current', messages } },
    nodeStates: { n: { repairRound } },
    invocations: [{ id: 'active' }, { id: 'old' }],
    policy: { budgets: { maxCalls: 5 } },
  })
  const node = stepFixture({ id: 'n', writeScope: ['a', 'b'], dependsOn: [] })
  return toolExchange(state, node, 'work', 'current', 'active')
}
test('native repeated lookup pauses one method, preserves history and alternatives', () => {
  const before = structuredClone(duplicate)
  const result = exchange(duplicate)
  const names = result.tools.map((t) => t.function.name)
  assert(!names.includes('read_file'))
  assert(names.includes('search') && names.includes('replace'))
  assert.match(result.messages[0].content, /4 次/)
  assert.match(result.messages[0].content, /结果均重复/)
  assert.deepEqual(duplicate, before)
  assert.deepEqual(result.messages.slice(1), duplicate.slice(1))
  assert(exchange([...duplicate, ...pair('3', 'b')]).tools.some((t) => t.function.name === 'read_file'))
  assert(exchange(duplicate, false).tools.some((t) => t.function.name === 'read_file'))
})
test('repair compares full source before truncation and retains the changed last reply', () => {
  const body = 'x'.repeat(600)
  const result = exchange([user, ...pair('a', 'a', body), ...pair('b', 'a', `${body}!`)], true, 1)
  assert(result.tools.some((t) => t.function.name === 'read_file'))
  assert.match(result.messages[0].content, /失败位置/)
  assert(result.messages.at(-1)?.content.includes('!'))
})
