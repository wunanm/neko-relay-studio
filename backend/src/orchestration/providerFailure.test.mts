import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCatTeam } from './drivers/antigravity/agent.mts'
import { parseNeko } from './drivers/antigravity/cli.mts'
import { completion } from './drivers/shared/completion.mts'

test('a direct tool request may reconnect only before connection and only once', async (t) => {
  const run = () =>
    completion(
      'https://example.invalid',
      '',
      'offline',
      { signal: AbortSignal.timeout(5000), messages: [], tools: [{}] },
      '百炼'
    )
  for (const code of [
    'UND_ERR_CONNECT_TIMEOUT',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_SOCKET',
  ]) {
    let calls = 0
    const mock = t.mock.method(globalThis, 'fetch', async () => {
      calls++
      throw Object.assign(new TypeError('fetch failed'), { cause: { code } })
    })
    await assert.rejects(run(), /fetch failed/)
    assert.equal(calls, ['UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code) ? 2 : 1)
    mock.mock.restore()
  }
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    return new Response('', { status: 503 })
  })
  await assert.rejects(run(), /503/)
  assert.equal(calls, 1)
})

test('Agy unsuccessful result retains measured usage without marking success or exposing raw provider errors', async () => {
  const cats = createCatTeam({
    detect: async () => ({ neko: true }),
    models: async () => cats.members.map((m) => ({ id: m.agentId })),
    quota: async () => ({ text: 'Gemini Models\tWeekly\t75%\tsoon\nGemini Models\tFive Hour\t80%\tsoon' }),
    async invoke() {
      return parseNeko(
        JSON.stringify({
          event: 'result',
          result: {
            status: 'ERROR',
            error: 'private raw failure',
            usage: { input_tokens: 80, output_tokens: 12, cache_read_tokens: 50 },
          },
        })
      )
    },
  })
  const agent = cats.members[0]
  for (const [native, usage] of [
    [{}, { input: 80, output: 12, cacheRead: 50 }],
    [
      { threadId: 'old', totals: { input: 40, output: 5, cacheRead: 20 } },
      { input: 40, output: 7, cacheRead: 30 },
    ],
    [{ threadId: 'unconfirmed' }, undefined],
  ] as const) {
    const result = await agent.runNative({
      native: { ...native, workspacePath: '', onThread() {}, onEvent() {} },
      signal: new AbortController().signal,
      prompt: 'demo',
      bindAccount: () => true,
    })
    assert.equal(result.status, 'unknown')
    assert('reason' in result)
    assert.equal(result.reason, 'AGY_INVALID_RESULT')
    assert.deepEqual('usage' in result ? result.usage : undefined, usage)
    assert(!JSON.stringify(result).includes('private'))
  }
})
