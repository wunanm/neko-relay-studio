import { createCatTeam } from './drivers/antigravity/agent.mts'
import { consultationArgs } from './drivers/antigravity/cli.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { rejectedBeforeStart, consultWithCatalog } from './drivers/antigravity/catalogFailure.mts'
const model = 'claude-sonnet-5-5-medium'
const frame = {
  args: ['--model', model],
  code: 1,
  exitSignal: null,
  out: '',
  err: `E1225 14:31:25.382658       1 printmode.go:331] Print mode: invalid model selection (--model "${model}" --effort ""): model ${model} is not recognized as a known model or custom model in settings`,
}
const failure = Object.assign(Error(), { code: 'AGY_MODEL_REJECTED' })
test('exact startup refusal only, never arbitrary network errors or outputs', () => {
  assert.ok(rejectedBeforeStart(frame))
  for (const override of [
    { err: '503 UNAVAILABLE' },
    { code: 0 },
    { out: '{"event":"init"}' },
    { exitSignal: 'SIGTERM' },
    { args: ['--model', 'other'] },
  ])
    assert.equal(rejectedBeforeStart({ ...frame, ...override }), false)
})
test('revalidate once, same model, no replay after uncertainty, cancellation or usage', async () => {
  for (const scenario of ['recover', 'cancel', 'usage', 'refused', 'blocked', 'unknown']) {
    const abort = new AbortController()
    const request = { consultation: true, signal: abort.signal, model }
    let calls = 0
    const run = consultWithCatalog(
      async (input) => {
        calls++
        assert.equal(input, request)
        if (scenario === 'usage') throw Object.assign(Error(), { code: failure.code, usage: { input: 1 } })
        if (scenario === 'unknown') throw Error('503')
        if (calls === 1 || scenario === 'refused') throw failure
        return 'ok'
      },
      request,
      () => {
        if (scenario === 'cancel') abort.abort()
        return scenario !== 'blocked'
      }
    )
    if (scenario === 'recover') assert.equal(await run, 'ok')
    else await assert.rejects(run)
    assert.equal(calls, ['recover', 'refused'].includes(scenario) ? 2 : 1)
  }
})

test('Claude retry keeps the model and creates a fresh exclusive consultation profile', async () => {
  const attempts: string[] = []
  const team = createCatTeam({
    detect: async () => ({ neko: true }),
    models: async () => [{ id: `neko:${model}` }],
    quota: async () => ({ text: 'Claude\tWeekly\t100%' }),
    invoke: async (request) => {
      assert.equal(request.model, `neko:${model}`)
      await consultationArgs(request.workspacePath)
      attempts.push(request.workspacePath)
      if (attempts.length === 1) throw failure
      return { rawResponse: 'ok' }
    },
  })
  await team.refresh()
  const result = await team.claude[0].run({ kind: 'consultation', prompt: 'test', bindAccount: () => true })
  assert.equal(result.status, 'succeeded')
  assert.equal(new Set(attempts).size, 2)
})
