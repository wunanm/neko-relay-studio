import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import { type TestContext, test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { codexAgent, subscription } from './drivers/codex/agent.mts'
import { codexConversations } from './drivers/codex/conversationPool.mts'
import { readDecision, relayTool } from './drivers/relayTool.mts'

// The child is a local JSON-RPC fixture with no inherited login or network.
// It requires a fresh thread and a new quota check before every turn.
const fixture = `
const lines = require('node:readline').createInterface({input:process.stdin})
const send = frame => process.stdout.write(JSON.stringify(frame)+'\\n')
let thread, counter=0, logins=0, checks=0, init=0, prompt=''
lines.on('line', line => {
  const {id,method,params}=JSON.parse(line)
  const reply=result=>send({id,result})
  const refuse=()=>send({id,error:{message:'forbidden'}})
  if(method==='initialize'){if(++init>1)return refuse();return reply({})}
  if(method==='initialized')return
  if(method==='thread/start'){
    if(thread||!params.ephemeral||params.sandbox!=='read-only'||params.approvalPolicy!=='never'||params.config['features.shell_tool'])return refuse()
    if(counter>0)send({id:2,error:{message:'late response'}})
    thread='topic-'+(++counter)
    return reply({thread:{id:thread}})
  }
  if(method==='account/read'){
    logins++
    return reply({account:{type:'chatgpt',email:prompt==='switch'?'other@example.invalid':'test@example.invalid'}})
  }
  if(method==='account/rateLimits/read'){
    checks++
    return reply({rateLimits:{primary:{resetsAt:Date.now()/1000+3600,usedPercent:prompt==='exhaust'?100:50}}})
  }
  if(method==='turn/start'){
    if(logins!==counter||checks!==counter||thread!==params.threadId)return refuse()
    prompt=params.input[0].text
    if(prompt==='crash')process.exit(1)
    reply({turn:{id:'turn-'+counter}})
    if(prompt==='hang')return
    if(prompt.startsWith('interim-')||prompt==='legacy-delta'){
      const turnId='turn-'+counter
      const legacy=prompt==='legacy-delta'
      const item={id:'m',type:'agentMessage',phase:'commentary',text:'interim'}
      if(prompt==='interim-start')send({method:'item/started',params:{threadId:thread,turnId,item}})
      send({method:'item/agentMessage/delta',params:{threadId:thread,turnId,itemId:'m',delta:legacy?'legacy':'interim'}})
      if(prompt==='interim-stream')send({method:'item/completed',params:{threadId:thread,turnId,item}})
      const turn={id:turnId,status:'completed',items:prompt==='interim-only'?[item]:[]}
      return send({method:'turn/completed',params:{threadId:thread,turn}})
    }
    if(prompt==='recover-final'||prompt==='wrong-turn'||prompt==='terminal-error'){
      const turnId='turn-'+counter
      const ended=turn=>send({method:'turn/completed',params:{threadId:thread,turn}})
      send({method:'item/completed',params:{threadId:thread,turnId,item:{type:'agentMessage',phase:'commentary',text:'interim'}}})
      const items=[{type:'agentMessage',phase:'final_answer',text:'verified'}]
      if(prompt==='wrong-turn'){
        ended({id:'other',status:'completed',items})
        return process.stdin.destroy()
      }
      if(prompt==='terminal-error')return ended({id:turnId,status:'completed',error:{message:'untrusted'},items})
      send({method:'thread/tokenUsage/updated',params:{threadId:thread,turnId,tokenUsage:{total:{inputTokens:21,outputTokens:4}}}})
      send({method:'thread/tokenUsage/updated',params:{threadId:thread,turnId:'other',tokenUsage:{total:{inputTokens:900,outputTokens:901}}}})
      return ended({id:turnId,status:'completed',items})
    }
    send({method:'item/agentMessage/delta',params:{threadId:'old',itemId:'noise',delta:'stale'}})
    send({method:'item/agentMessage/delta',params:{threadId:thread,itemId:'answer',delta:prompt}})
    const report=JSON.stringify({pid:process.pid,thread,init,checks,logins,prompt,schema:params.outputSchema})
    const text=prompt.startsWith('relay-')?JSON.stringify({action:'next',to:'peer',text:report,question:'review?',options:[]}):report
    send({method:'item/completed',params:{threadId:thread,item:{type:'agentMessage',text}}})
    send({method:'item/completed',params:{threadId:'old',item:{type:'agentMessage',text:'stale'}}})
    send({method:'turn/completed',params:{threadId:thread,turn:{id:'turn-'+counter,status:'completed'}}})
    return
  }
  if(method==='thread/unsubscribe'&&thread===params.threadId){
    thread=undefined
    return prompt==='old-server'?refuse():reply({status:'unsubscribed'})
  }
  refuse()
})
`

function setup(t: TestContext, idleMs = 60000) {
  const paths: string[] = []
  let starts = 0
  const sessions = codexConversations({
    idleMs,
    launch(_command, args, options) {
      starts++
      assert.deepEqual(args, ['app-server', '--listen', 'stdio://'])
      return spawn(process.execPath, ['-e', fixture], {
        ...options,
        env: { SystemRoot: process.env.SystemRoot },
      })
    },
  })
  t.after(() => sessions.close())
  const transport = {
    ...sessions,
    async acquire(scope: string, model: string) {
      const lease = await sessions.acquire(scope, model)
      assert(lease)
      paths.push(lease.slot.workspacePath)
      lease.slot.catalog(() => Promise.resolve(undefined))
      return lease
    },
  }
  const agent = codexAgent({ model: 'isolated-fixture' }, transport)
  const deltas: string[] = []
  const accountKey = subscription(
    { type: 'chatgpt', email: 'test@example.invalid' },
    { primary: { resetsAt: Date.now() / 1000 + 3600, usedPercent: 50 } }
  ).accountKey
  const run = (
    prompt: string,
    conversationScope = 'alpha',
    controller = new AbortController(),
    output: {
      tools?: object[]
      outputSchema?: object
      orchestrationMcp?: { url: string; token: string; expires: number }
    } = {}
  ) =>
    agent.run({
      prompt,
      conversationScope,
      kind: 'consultation',
      images: [],
      outputSchema: undefined,
      ...output,
      signal: controller.signal,
      onRequestId() {
        if (prompt === 'hang') controller.abort()
      },
      onDelta(frame) {
        if ('textDelta' in frame && typeof frame.textDelta === 'string') deltas.push(frame.textDelta)
      },
      bindAccount: (info) => info.accountKey === accountKey,
    })
  async function reply(prompt: string, scope = 'alpha') {
    const answer = await run(prompt, scope)
    assert.equal(answer.status, 'succeeded')
    assert('summary' in answer && answer.summary)
    return JSON.parse(answer.summary)
  }
  return { agent, sessions, paths, deltas, run, reply, starts: () => starts }
}

test('Codex recovers the acknowledged final answer and meter from matching terminal evidence', async (t) => {
  const { run, starts } = setup(t)
  const result = await run('recover-final')
  assert.equal(result.status, 'succeeded')
  assert('summary' in result)
  assert.equal(result.summary, 'verified')
  assert.equal(result.receipt, 'turn-1')
  assert.deepEqual(result.usage, { input: 21, output: 4 })
  assert.equal(starts(), 1)
})
test('Codex accepts a legacy unphased delta with a matching completed turn', async (t) => {
  const { run } = setup(t)
  const result = await run('legacy-delta')
  assert.equal(result.status, 'succeeded')
  assert('summary' in result)
  assert.equal(result.summary, 'legacy')
})
for (const prompt of ['wrong-turn', 'terminal-error', 'interim-only', 'interim-stream', 'interim-start']) {
  test(`Codex leaves ${prompt} unresolved without replaying a turn`, async (t) => {
    const { run, starts } = setup(t)
    assert.equal((await run(prompt)).status, 'unknown')
    assert.equal(starts(), 1)
  })
}

test('Codex transport / relay uses only the host schema on each fresh thread, with no JSON deltas', async (t) => {
  const { agent, run, reply, starts, deltas } = setup(t)
  assert.equal(agent.structuredConversation, true)
  const schema = relayTool.function.parameters
  async function relay(prompt: string) {
    const result = await run(prompt, 'relay', undefined, { tools: [relayTool], outputSchema: schema })
    assert.equal(result.status, 'succeeded')
    assert('summary' in result)
    const decision = readDecision(result)
    assert.equal(decision?.action, 'next')
    assert.equal(decision.to, 'peer')
    const report = JSON.parse(decision.text)
    assert.deepEqual(report.schema, schema)
    assert.equal(report.prompt, prompt)
    return report
  }
  const first = await relay('relay-1')
  const second = await relay('relay-2')
  assert.equal(first.pid, second.pid)
  assert.notEqual(first.thread, second.thread)
  assert.deepEqual([second.init, second.logins, second.checks], [1, 2, 2])
  assert.deepEqual(deltas, [])
  const chat = await reply('normal chat')
  assert.notEqual(chat.pid, second.pid)
  assert(!Object.hasOwn(chat, 'schema'))
  assert.equal(starts(), 2)
})

test('Codex transport / foreign tools, copied schemas and MCP cannot obtain a warm process', async (t) => {
  const { run, paths, starts } = setup(t)
  const schema = relayTool.function.parameters
  const relay = { tools: [relayTool], outputSchema: schema }
  for (const output of [
    { outputSchema: schema },
    { tools: [relayTool] },
    { ...relay, tools: [structuredClone(relayTool)] },
    { ...relay, tools: [relayTool, relayTool] },
    { ...relay, outputSchema: structuredClone(schema) },
    { ...relay, orchestrationMcp: { url: 'http://127.0.0.1:1', token: 'fixture', expires: 1 } },
  ]) {
    // Abort before any one-shot CLI can launch. A pooled checkout would still
    // be observable in paths even if the request never reached turn/start.
    const controller = new AbortController()
    controller.abort()
    assert.equal((await run('skip', 'relay', controller, output)).status, 'not_started')
  }
  assert.deepEqual(paths, [])
  assert.equal(starts(), 0)
})

test('Codex transport / one handshake, new ephemeral threads, fresh quota checks, no cross-frame or group leakage', async (t) => {
  const { reply, starts, deltas, sessions, paths } = setup(t)
  const first = await reply('hello')
  const second = await reply('next')
  assert.equal(first.pid, second.pid)
  assert.notEqual(first.thread, second.thread)
  assert.deepEqual([second.init, second.checks, second.logins], [1, 2, 2])
  assert.deepEqual(deltas, ['hello', 'next'])
  assert.equal(starts(), 1)
  await reply('separate', 'beta')
  assert.equal(starts(), 2)
  sessions.invalidate()
  await reply('after settings')
  assert.equal(starts(), 3)
  await sessions.close()
  for (const dir of paths) await assert.rejects(access(dir), { code: 'ENOENT' })
})

test('Codex transport / expired quota, changed identity and legacy unsubscribe retire the child without replay', async (t) => {
  const { reply, run, starts } = setup(t)
  await reply('exhaust')
  const denied = await run('denied')
  assert('reason' in denied)
  assert.equal(denied.reason, 'QUOTA_EXHAUSTED')
  await reply('switch')
  const wronguser = await run('wrong user')
  assert('reason' in wronguser)
  assert.equal(wronguser.reason, 'CONNECTION_CHANGED')
  await reply('old-server')
  await reply('fresh')
  assert.equal(starts(), 4)
})

test('Codex transport / a submitted crash or cancel is never retried, idle and busy leases stay isolated', async (t) => {
  const { reply, run, starts, sessions } = setup(t, 200)
  assert.equal((await run('crash')).status, 'unknown')
  assert.equal(starts(), 1)
  const hang = await run('hang')
  assert('reason' in hang)
  assert.equal(hang.reason, 'CLI_INTERRUPTED')
  assert.equal(starts(), 2)
  await reply('ok')
  await pause(350)
  await reply('expired')
  assert.equal(starts(), 4)
  const first = await sessions.acquire('another', 'model')
  assert(first)
  assert.equal(await sessions.acquire('another', 'model'), undefined)
  await first.release()
})
