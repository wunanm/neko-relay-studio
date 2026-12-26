import test from 'node:test'
import assert from 'node:assert/strict'
import { acpUsage, type AcpReply } from '../acpSession.mjs'
import { bindAntigravityModel } from './drivers/antigravity/acp.mjs'
import { acpTransport } from './drivers/shared/acpTransport.mjs'

const gemini = 'gemini-4-neon'
const claude = 'claude-sonnet-5-5'
function session(model = gemini, level = 'high'): AcpReply {
  const levels = model === claude ? ['low', 'medium', 'high'] : ['low', 'medium', 'high', 'xhigh']
  return {
    sessionId: 'temporary',
    configOptions: [
      { id: 'model', currentValue: model, options: [{ value: gemini }, { value: claude }] },
      { id: 'thought_level', currentValue: level, options: levels.map((value) => ({ value })) },
    ],
    models: {
      currentModelId: `${model}-${level}`,
      availableModels: [`${gemini}-high`, `${gemini}-xhigh`, `${claude}-low`].map((modelId) => ({ modelId })),
    },
  }
}

test('Antigravity confirms model and effort independently, using the new model’s levels', async () => {
  const calls: string[] = []
  await bindAntigravityModel(
    async (method, params) => {
      assert.equal(method, 'session/set_config_option')
      assert('configId' in params && 'value' in params)
      calls.push(`${params.configId}=${String(params.value)}`)
      return calls.length === 1 ? session(gemini) : session(gemini, 'xhigh')
    },
    session(claude, 'low'),
    `${gemini}-xhigh`
  )
  assert.deepEqual(calls, [`model=${gemini}`, 'thought_level=xhigh'])
  await bindAntigravityModel(async () => assert.fail('unexpected RPC'), session(), `${gemini}-high`)
})

test('Antigravity rejects mismatches before submission and never borrows a missing level', async () => {
  await assert.rejects(
    bindAntigravityModel(async () => assert.fail('invalid tier'), session(), `${claude}-xhigh`),
    { code: 'ACP_MODEL_UNAVAILABLE' }
  )
  await assert.rejects(
    bindAntigravityModel(async () => session(), session(), `${claude}-low`),
    { code: 'ACP_MODEL_UNCONFIRMED' }
  )
  await assert.rejects(
    bindAntigravityModel(async () => session(gemini, 'low'), session(claude), `${claude}-low`),
    { code: 'ACP_MODEL_UNCONFIRMED' }
  )
  await assert.rejects(
    bindAntigravityModel(
      async () => ({ configOptions: session(claude).configOptions?.slice(0, 1) }),
      session(),
      `${claude}-low`
    ),
    { code: 'ACP_MODEL_UNCONFIRMED' }
  )
})
test('an ACP auth failure does not expose vendor details, auto-login or submit, and invalidation permits a fresh probe', async (t) => {
  const child = `
   require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
     const {method,id}=JSON.parse(line)
     const send=msg=>console.log(JSON.stringify({jsonrpc:'2.0',id,...msg}))
     if(method==='initialize')return send({result:{protocolVersion:1,authMethods:[{id:'oauth-personal'}]}})
     if(method==='session/new')return send({error:{code:-32000,message:'private'}})
     process.exit(2)
   })`
  let probes = 0
  const acp = acpTransport({
    source: 'native',
    discover: async () => {
      probes++
      return {
        prepare: async () => ({ file: process.execPath, args: ['-e', child], env: {} }),
        configure: bindAntigravityModel,
      }
    },
  })
  t.after(() => acp.close())
  const run = () =>
    acp.run({
      scope: 'group',
      model: `${gemini}-high`,
      prompt: 'unused',
      signal: AbortSignal.timeout(10000),
      canSubmit: () => assert.fail('submission'),
    })
  assert.equal(await run(), undefined)
  assert.equal(acp.status.reason, 'ACP_AUTH_REQUIRED')
  assert.equal(acp.status.rpcCode, -32000)
  assert.doesNotMatch(JSON.stringify(acp.status), /private/)
  assert.equal(await run(), undefined)
  assert.equal(probes, 1)
  acp.invalidate()
  await run()
  assert.equal(probes, 2)
})

test('ACP receipts keep reported token categories and leave incomplete usage unconfirmed', () => {
  assert.deepEqual(
    acpUsage({
      inputTokens: 9,
      outputTokens: 3,
      cachedReadTokens: 8,
      cachedWriteTokens: 0,
      thoughtTokens: 1,
      totalTokens: 12,
    }),
    { input: 9, output: 3, cacheRead: 8, cacheWrite: 0, thinking: 1, reportedTotal: 12 }
  )
  assert.equal(acpUsage({ outputTokens: 3 }), undefined)
  assert.deepEqual(acpUsage({ inputTokens: 0, outputTokens: 3, totalTokens: -1 }), { input: 0, output: 3 })
})

test('a single rejected model does not pause other models before the next consultation', async (t) => {
  const acp = acpTransport({
    source: 'native',
    discover: async () => ({
      prepare: async () => {
        throw Object.assign(Error(), { code: 'ACP_MODEL_UNAVAILABLE' })
      },
    }),
  })
  t.after(() => acp.close())
  const answer = await acp.run({
    scope: 'isolated',
    model: claude,
    prompt: 'unused',
    signal: AbortSignal.timeout(10000),
    canSubmit: () => false,
  })
  assert.equal(answer, undefined)
  assert.equal(acp.status.reason, 'ACP_MODEL_UNAVAILABLE')
  assert(await acp.probe())
})
