import test from 'node:test'
import assert from 'node:assert/strict'
import { readDecision } from './drivers/relayTool.mjs'

const decision = { action: 'done', text: '已完成喵！', to: '', question: '', options: [] }
const payload = JSON.stringify(decision)
const call = (args = payload) => ({
  type: 'function',
  function: { name: 'submit_relay', arguments: args },
})
const native = (summary: unknown, args = payload) => readDecision({ summary, toolCalls: [call(args)] })

test('native tool accepts bounded commentary containing formatting, tool names and unrelated JSON', () => {
  for (const summary of [
    '已通过 submit_relay 提交结果。',
    '[核对完成] 下面通过 `submit_relay` 提交结果。',
    '检查项 {"status":"ok"}，已提交喵~',
    '文'.repeat(320),
  ])
    assert.deepEqual(native(summary), decision)
  assert.equal(native('文'.repeat(321)), undefined)
  assert.equal(native({}), undefined)
  assert.equal(native('NEKO_NEXT other'), undefined)
})

test('only one native call is allowed and its arguments must match the complete schema', () => {
  assert.equal(readDecision({ toolCalls: [call(), call()], summary: '[已完成]' }), undefined)
  assert.equal(readDecision({ toolCalls: [], summary: payload }), undefined)
  assert.equal(native('完成', '{"action":"done","text":"缺少其他必填字段"}'), undefined)
  assert.equal(native('完成', JSON.stringify({ ...decision, file: 'project' })), undefined)
  assert.equal(native('完成', JSON.stringify({ ...decision, options: [{}] })), undefined)
})

test('a second decision cannot be hidden in native commentary by a wrapper or a fence', () => {
  for (const conflict of [
    payload,
    `还有一项 [${payload}]`,
    `额外决定：\n\`\`\`json\n${payload}\n\`\`\``,
    '含 {未闭合 的说明和 {"nested":{"\\u0061ction":"done","text":"另一项"}}',
    '先说明 {"status":true} 再提交 {"action":"ask","question":"下一步？"}',
  ])
    assert.equal(native(conflict), undefined)
})

test('fenced fallback accepts code examples inside text without treating them as another decision', () => {
  const fenced = (value: { action: string; text: string }) =>
    ['```json', JSON.stringify(value), '```'].join('\n')
  const text = `示例喵~\n${fenced({ action: 'ask', text: '括号 }{ [] 和转义 "' })}`
  const summary = `已整理。\n${fenced({ action: 'done', text })}`
  assert.deepEqual(readDecision({ summary }), { ...decision, text })
  assert.equal(readDecision({ summary: summary + payload }), undefined)
  assert.deepEqual(native('[完成]', JSON.stringify({ ...decision, text })), { ...decision, text })
})

test('top-level duplicate keys are rejected, including Unicode aliases, without counting string contents', () => {
  for (const key of ['"action"', '"\\u0061ction"', '"act\\u0069on"', '"text"']) {
    const duplicate = `{\n ${key} : "old",${payload.slice(1)}`
    assert.equal(readDecision({ summary: duplicate }), undefined)
    assert.equal(native('正常说明', duplicate), undefined)
  }
  const escaped = payload.replace('"action"', '"\\u0061ction"')
  assert.deepEqual(native('', escaped), decision)
  const ask = {
    ...decision,
    action: 'ask',
    question: '如何选择？',
    options: ['"action": {', '引号 \\" 与反斜杠 \\'],
  }
  assert.deepEqual(readDecision({ summary: JSON.stringify(ask) }), ask)
})
