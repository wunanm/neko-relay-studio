import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/channels/composer.ts', import.meta.url))],
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
})
const {
  address,
  mentionTrigger,
  insertMention,
  groupHistoryAllowed,
  defaultRecipient,
  compatibleDraft,
  readAttachment,
} = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`)
const members = ['猫猫', '小龙', '阿明', 'Guest Agent'].map((id) => ({ id }))
const parse = (text: string) => address(text, members, (id: string) => id)
test('history control and request share the same per-message scope, including library use', () => {
  const draft = { text: '检查方案', quote: 'previous' }
  assert.equal(groupHistoryAllowed(draft, false, '', false), true)
  assert.equal(groupHistoryAllowed(draft, false, '', true), false)
  assert.equal(groupHistoryAllowed(draft, true, '', false), false)
  assert.equal(groupHistoryAllowed(draft, false, 'topic', false), false)
  for (const extra of [{ taskId: 'task' }, { resolveRound: 'round' }, { handoff: true }])
    assert.equal(groupHistoryAllowed({ ...draft, ...extra }, false, '', false), false)
})
test('typed mentions recognize the exact local roster in order, deduplicating repeats', () => {
  assert.deepEqual(parse('登录报错请 @猫猫 和 @小龙 帮忙看下').recipients, members.slice(0, 2))
  assert.deepEqual(parse('请@猫猫，@小龙、@阿明，@Guest Agent。再@小龙！').recipients, members)
  const mixed = parse('请 @未加入 和 @猫猫 帮忙')
  assert.deepEqual(mixed.recipients, [members[0]])
  assert.equal(mixed.invalid, false)
  assert.match(mixed.rest, /@未加入/)
  assert.ok(address('@重名 你好', members, () => '重名').invalid)
})
test('mail, Markdown code and quotes never activate paid recipients or open the picker', () => {
  for (const text of [
    'user@猫猫',
    '姓名@猫猫.com',
    '@猫猫助手',
    '“@猫猫”',
    '「@猫猫」',
    '> @猫猫',
    '`@猫猫`',
    '``test ` @猫猫 ``',
    '```txt\n@猫猫\n```',
    '~~~ts\n@猫猫\n~~~',
    '```txt\n@猫猫\nmore',
  ]) {
    assert.equal(parse(text).recipients.length, 0, text)
  }
  for (const text of ['address@', '```\n@', '> 请 @', '`@', '“@'])
    assert.equal(mentionTrigger(text, text.length), false, text)
})
test('picker preserves text and the cursor when inserting into the middle', () => {
  const draft = '登录报错请 @帮忙看下'
  const place = draft.indexOf('@') + 1
  assert.ok(mentionTrigger(draft, place))
  const edit = insertMention(draft, place, '猫猫')
  assert.equal(edit.text, '登录报错请 @猫猫 帮忙看下')
  assert.equal(edit.caret, edit.text.indexOf('帮'))
  assert.equal(insertMention('请 帮忙', 2, '小龙').text, '请 @小龙 帮忙')
  assert.equal(insertMention('邮箱 x@', 5, '猫猫'), undefined)
})

test('default addressee is the latest ordinary exchange in this topic, then lead or first available', () => {
  const seats = [...members, { id: 'lead', role: '主理人' }]
  const reply = (id: string, target: string, extra = {}) => [
    { id, kind: 'ask', sender: 'user', target, ...extra },
    { id: `${id}-r`, quote: id, kind: 'reply', sender: target, ...extra },
  ]
  const messages = [
    ...reply('a', '小龙'),
    ...reply('b', '阿明', { batch: 'both' }),
    ...reply('c', '猫猫', { thread: 'topic' }),
    ...reply('d', '猫猫', { collapsed: 1 }),
  ]
  assert.equal(defaultRecipient(seats, messages, '', () => true).id, '小龙')
  assert.equal(defaultRecipient(seats, messages, 'topic', () => true).id, '猫猫')
  assert.equal(defaultRecipient(seats, messages, '', (s: { id: string }) => s.id !== '小龙').id, 'lead')
  assert.equal(defaultRecipient(seats, [], '', (s: { id: string }) => s.id === '猫猫').id, '猫猫')
  assert.equal(
    defaultRecipient([], [], '', () => true),
    undefined
  )
  assert.equal(parse('给 @陌生人 的草稿').unknown, true)
})
test('only effort changes within one available route can reuse a draft', () => {
  const base = {
    key: 'old',
    model: 'M',
    modelId: 'A',
    agentId: 'local',
    driver: 'bound',
    effort: 'high',
    price: 'quota',
  }
  const medium = { ...base, key: 'new', effort: 'medium' }
  assert.ok(compatibleDraft(base, medium))
  for (const field of ['model', 'modelId', 'driver', 'agentId', 'price'])
    assert.equal(compatibleDraft(base, { ...medium, [field]: 'changed' }), false)
  assert.equal(compatibleDraft(undefined, medium), false)
})
test('accept a complete 32k UTF-8 source and block oversize or hidden files', async () => {
  const source = (text: string) => new File([text], 'demo.ts')
  assert.equal((await readAttachment(source('字'.repeat(32000)))).text.length, 32000)
  await assert.rejects(readAttachment(source('x'.repeat(32001))), /32000/)
  await assert.rejects(readAttachment(new File(['a'], '.env')), /敏感/)
})
