import assert from 'node:assert/strict'
import { test } from 'node:test'
import { consultationScope } from './conversationScope.mts'

test('接力只为具备结构化响应能力的工友复用进程，绝不续用普通咨询的上下文', () => {
  const entry = {
    input: { groupHistory: true },
    group: { kind: 'group', revision: 2 },
    target: 'review',
    channelId: 'alpha',
    agent: { consultation: { key: 'seat' } },
    material: { message: 'hello' },
    prompt: 'hello',
  }
  const plain = consultationScope(entry)
  assert.ok(plain.conversationChain)
  assert.deepEqual(consultationScope({ ...entry, grant: {} }), {})
  const relay = { ...entry, agent: { ...entry.agent, structuredConversation: true }, grant: {} }
  const first = consultationScope(relay)
  assert.ok(first.conversationScope)
  assert.equal(first.conversationChain, undefined)
  assert.notEqual(first.conversationScope, plain.conversationScope)
  assert.equal(first.conversationScope, consultationScope({ ...relay, spec: 'next' }).conversationScope)
  assert.notEqual(
    first.conversationScope,
    consultationScope({ ...relay, channelId: 'beta' }).conversationScope
  )
  for (const restricted of [{ picture: true }, { access: {} }, { input: { attachments: ['a'] } }]) {
    assert.deepEqual(consultationScope({ ...relay, ...restricted }), {})
  }
})
