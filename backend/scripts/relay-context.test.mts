import assert from 'node:assert/strict'
import test from 'node:test'
import { historyBudget } from '../src/orchestration/roomPrompt.mts'
import { contextCase, gradeChatAnswer, sourceCase } from './relay-context.mts'

test('chat can quote a different stage without changing exact-match scoring or accepting ambiguous results', () => {
  const reply = '引用【小计=774】，所以【结算=738】喵~'
  assert.deepEqual(gradeChatAnswer(reply, '738', 2), { exact: false, matched: true })
  assert.equal(gradeChatAnswer(reply, '738', undefined).matched, false)
  assert.equal(gradeChatAnswer('738', '738', undefined).exact, true)
  for (const text of [
    undefined,
    '【结算=7380】',
    '【小计=738】',
    '【结算=738】【结算=0】',
    'ERROR【结算=738】',
  ])
    assert.equal(gradeChatAnswer(text, '738', 2).matched, false)
})
test('long-context cases respect attachment limits and have one known answer per stage', () => {
  const seats = ['a', 'b', 'c', 'd'].map((id) => ({ id }))
  for (let i = 0; i < 4; i++) {
    const { attachments, expected } = sourceCase(i)
    const amounts = attachments.map((file) => {
      assert.ok(file.text.length > 9900 && file.text.length <= 12000)
      const matches = [...file.text.matchAll(/核准数量(\d+)件/g)]
      assert.equal(matches.length, 1)
      return Number(matches[0][1])
    })
    assert.equal(amounts.join('/'), expected)
    const { message, expected: total } = contextCase(i, seats, false, expected)
    assert.ok(message.length > 3800 && message.length <= 4000)
    assert.equal(Number(total), amounts[0] + amounts[1] - amounts[2])
    const repair = contextCase(i, seats, true)
    assert.ok(repair.message.length <= 4000)
    assert.match(repair.message, /text 只写一个半角数字“0”/)
    assert.notEqual(repair.expected, '0')
  }
})
test('repair cases reproduce inventory and prescribe a wrong first draft without a sample identifier', () => {
  const seats = [{ id: 'claude' }, { id: 'dsh' }]
  for (const [id, total] of [
    [142, 1827],
    [146, 1867],
    [9999, 100397],
  ]) {
    const { message, expected } = contextCase(id, seats, true)
    assert.equal(expected, String(total))
    assert.ok(message.length <= 4000)
    assert.match(message, /text 只写一个半角数字“0”/)
    assert.doesNotMatch(message, /样本 0/)
    const [a, b, c] = [...message.matchAll(/核准数量(\d+)件/g)].map((match) => Number(match[1]))
    assert.equal(a + b - c, total)
  }
})
test('quoted stress material keeps room for the prior answer even without a declared model window', () => {
  for (const index of [0, 84, 207]) {
    const { attachments, expected } = sourceCase(index, true)
    const message = '合成复审要求'.repeat(32)
    const text = attachments.map((file) => file.text).join('\n')
    assert.ok(text.length >= 18500 && text.length < 19500)
    assert.ok(historyBudget(undefined, { message, attachments }) >= 1500)
    assert.ok(historyBudget(undefined, { message: `${text}\n${message}` }) >= 1500)
    assert.equal(historyBudget(undefined, { message, attachments: sourceCase(index).attachments }), 0)
    const codes = new Set<string>()
    for (const [part, file] of attachments.entries()) {
      const lines = file.text.split('\n')
      const current = lines.filter((row) => row.startsWith('有效清单'))
      assert.equal(current.length, 1)
      assert.equal(lines.indexOf(current[0]), [2, 75, 147][part])
      assert.ok(current[0].includes(`核准数量${expected.split('/')[part]}件`))
      for (const row of lines) if (row.startsWith('归档')) codes.add(row)
    }
    assert.equal(codes.size, 450)
  }
})
