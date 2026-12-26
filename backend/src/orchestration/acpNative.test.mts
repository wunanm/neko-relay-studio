import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { acpTransport } from './drivers/shared/acpTransport.mjs'
import { createCatTeam } from './drivers/antigravity/agent.mjs'
import { consultationScope } from './conversationScope.mjs'
import { installedClaudeAdapter } from './drivers/claude/acp.mjs'
import { catVariants } from './drivers/antigravity/models.mjs'

const model = catVariants[0].modelId
async function setup(t: import('node:test').TestContext, mode = 'ok') {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-test-native-acp-'))
  const journal = path.join(dir, 'calls')
  const file = path.join(dir, 'sim.cjs')
  const sessions: string[] = []
  await writeFile(journal, '')
  await writeFile(file, fixtureSource)
  const acp = acpTransport({
    source: 'native',
    timeoutMs: 3000,
    discover: async () => ({
      shared: {
        binary: file,
        prepareSession: async (base: string) => {
          const cwd = await mkdtemp(path.join(base, 'chat-'))
          sessions.push(cwd)
          return cwd
        },
      },
      prepare: async () => ({ file: process.execPath, args: [file, journal, mode, model], env: {} }),
    }),
  })
  let fallbacks = 0
  const team = createCatTeam({
    acp,
    detect: async () => ({ neko: true }),
    models: async () => [{ id: `neko:${model}`, label: 'test' }],
    quota: async () => ({ text: 'Gemini Models\tFive Hour\t88%\t–\nGemini Models\tWeekly\t88%\t–' }),
    invoke: async () => {
      fallbacks++
      return { rawResponse: 'fallback' }
    },
  })
  const ask = async (
    channelId: string,
    message: string,
    history: unknown[] = [],
    input = {},
    signal = AbortSignal.timeout(10000)
  ) => {
    const group = { kind: 'group', revision: 1 }
    const material = { message, history }
    const prompt = `Neko\n${JSON.stringify(material)}`
    const scope = consultationScope({
      group,
      channelId,
      input: { groupHistory: true, ...input },
      target: 'neko',
      agent: { consultation: { key: 'tier' } },
      material,
      prompt,
      spec: '',
      access: undefined,
      grant: undefined,
      picture: undefined,
    })
    return team.members[0].run({ ...scope, kind: 'consultation', prompt, bindAccount: () => true, signal })
  }
  t.after(async () => {
    await team.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const calls = async () =>
    (await readFile(journal, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  return { dir, ask, acp, team, calls, sessions, fallbacks: () => fallbacks }
}
test('warm ACP sends no prompt, shares one process by account, isolates transcripts and fresh directories', async (t) => {
  const { acp, calls, sessions, team } = await setup(t)
  const run = async (scope: string, account: string) => {
    const answer = await acp.run({
      scope,
      account,
      model,
      prompt: '{"full":true}',
      chain: { before: 'same', after: () => 'same', prompt: '{"full":false}' },
      signal: AbortSignal.timeout(10000),
      canSubmit: () => true,
    })
    assert.equal(answer?.status, 'succeeded')
  }
  assert.equal(await acp.warm('seat', model, 'A'), true)
  assert.equal(await acp.warm('seat', model, 'A'), false)
  assert.equal(sessions.length, 1)
  assert.deepEqual(await calls(), [])
  await run('room1', 'A')
  assert.equal(sessions.length, 1)
  await run('room1', 'A')
  await run('room2', 'A')
  await run('room2', 'B')
  acp.invalidate()
  await run('room2', 'B')
  const [one, two, other, account, changed] = await calls()
  assert.equal(one.pid, two.pid)
  assert.equal(two.pid, other.pid)
  assert.equal(one.session, two.session)
  assert.notEqual(two.session, other.session)
  assert.equal(two.body.full, false)
  assert.equal(other.body.full, true)
  assert.notEqual(other.pid, account.pid)
  assert.notEqual(changed.pid, account.pid)
  assert.equal(new Set(sessions).size, 4)
  await team.close()
  for (const session of sessions) await assert.rejects(stat(session), { code: 'ENOENT' })
})
test('first prompt joins a pending warmup, a cancelled waiter never submits or falls through', async (t) => {
  const { acp, calls, sessions } = await setup(t)
  const key = 'seat'
  const warm = acp.warm(key, model)
  const controller = new AbortController()
  const cancelled = acp.run({
    scope: 'chat',
    seat: key,
    model,
    prompt: '{"cancelled":true}',
    signal: controller.signal,
    canSubmit: () => assert.fail('cancelled submission'),
  })
  const first = acp.run({
    scope: 'thread',
    seat: key,
    model,
    prompt: '{"ok":true}',
    signal: AbortSignal.timeout(10000),
    canSubmit: () => true,
  })
  controller.abort()
  assert.equal((await cancelled)?.status, 'not_started')
  assert.equal(await warm, true)
  assert.equal((await first)?.status, 'succeeded')
  assert.equal(sessions.length, 1)
  assert.deepEqual(
    (await calls()).map((call) => call.body),
    [{ ok: true }]
  )
})
test('a claimed warm session without a receipt never repeats a submitted prompt', async (t) => {
  const { acp, team, calls, fallbacks } = await setup(t, 'lost')
  assert.equal(team.members[0].prepareAcp?.('group'), true)
  assert.equal(team.members[0].prepareAcp?.('group'), false)
  const result = await team.members[0].run({
    kind: 'consultation',
    seatScope: 'group',
    conversationScope: 'context',
    prompt: '{"once":true}',
    signal: AbortSignal.timeout(10000),
    bindAccount: () => true,
  })
  assert.equal(result.status, 'unknown')
  assert.equal(acp.status.state, 'uncertain')
  assert.equal((await calls()).length, 1)
  assert.equal(fallbacks(), 0)
})
test('native model binds exactly and resumes only an unmodified host transcript', async (t) => {
  const { ask, calls, team, acp, fallbacks } = await setup(t)
  const history = [
    ['user', 'one'],
    ['neko', 'answer'],
  ]
  await ask('A', 'one')
  await ask('A', 'two', history)
  await ask('B', 'cross', history)
  await ask('A', 'withdrawn', [['user', 'one']])
  await ask('A', 'disabled', [], { groupHistory: false })
  const [one, two, other, changed, disabled] = await calls()
  assert.equal(one.pid, two.pid)
  assert.equal(one.session, two.session)
  assert.equal(two.body.history, undefined)
  assert.equal(two.body.message, 'two')
  assert.notEqual(two.pid, other.pid)
  assert.notEqual(changed.session, two.session)
  assert.notEqual(disabled.session, changed.session)
  assert.equal(acp.status.state, 'connected')
  assert.equal(fallbacks(), 0)
  await team.close()
  await assert.rejects(stat(one.cwd), { code: 'ENOENT' })
})
for (const mode of ['auth', 'wrong-model'])
  test(`native ${mode} falls back only before submission`, async (t) => {
    const { ask, calls, fallbacks, acp } = await setup(t, mode)
    await ask('A', 'one')
    assert.equal(fallbacks(), 1)
    assert.deepEqual(await calls(), [])
    assert.equal(acp.status.state, 'fallback')
    if (mode === 'auth') assert.equal(acp.status.rpcCode, -32000)
  })
test('an ACP turn without a terminal receipt never replays through the CLI', async (t) => {
  const { ask, calls, fallbacks } = await setup(t, 'lost')
  const response = await ask('A', 'once')
  assert.equal(response.status, 'unknown')
  assert.equal(fallbacks(), 0)
  assert.equal((await calls()).length, 1)
})
test('adapter discovery ignores relative paths and wrappers without launching a child', async (t) => {
  const { dir } = await setup(t)
  const key = process.platform === 'win32' ? 'claude-agent-acp.exe' : 'claude-agent-acp'
  const adapter = path.join(dir, key)
  await writeFile(adapter, 'inert')
  assert.equal(await installedClaudeAdapter({ PATH: dir }), adapter)
  assert.equal(await installedClaudeAdapter({ PATH: '.', NEKO_CLAUDE_ACP_EXECUTABLE: key }), undefined)
})

const fixtureSource =
  "const {appendFileSync}=require('node:fs')\nconst [file,mode,model]=process.argv.slice(2)\nconst send=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}))\nlet counter=0,chosen\nrequire('node:readline').createInterface({input:process.stdin}).on('line',line=>{\n const {method,id,params}=JSON.parse(line)\n const reply=result=>send({id,result})\n if(method==='initialize')reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}})\n if(method==='session/new'){\n  if(mode==='auth')return send({id,error:{code:-32000,message:'secret not for renderer'}})\n  chosen=undefined\n  reply({sessionId:String(++counter),configOptions:[{id:'model',currentValue:'different',options:[{value:mode==='wrong-model'?'not-requested':model}]}]})\n }\n if(method==='session/close')reply({})\n if(method==='session/set_config_option'){\n  chosen=params.value\n  reply({configOptions:[{id:'model',currentValue:chosen}]})\n }\n if(method==='session/prompt'){\n  if(chosen!==model)throw Error('model not selected')\n  const text=params.prompt[0].text\n  appendFileSync(file,JSON.stringify({pid:process.pid,cwd:process.cwd(),session:params.sessionId,body:JSON.parse(text.split('\\n').pop())})+'\\n')\n  if(mode==='lost')return process.exit(1)\n  send({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'answer'}}}})\n  reply({stopReason:'end_turn',usage:{inputTokens:6,outputTokens:1}})\n }\n})"
