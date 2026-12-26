import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { acpPool } from '../acpPool.mjs'
import type { AcpProfile } from '../acpSession.mjs'

async function fixture(t: import('node:test').TestContext, options = {}, mode = 'modern') {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-acp-pool-test-'))
  const file = path.join(root, 'driver.cjs')
  const journal = path.join(root, 'sent')
  await writeFile(
    file,
    `
 const {appendFileSync}=require('node:fs')
 const send=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}))
 let n=0,cwd
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {method,id,params}=JSON.parse(line)
 const reply=result=>send({id,result})
 if(method==='initialize')reply({protocolVersion:1})
 if(method==='session/new'){
   n++
   cwd=params.cwd
   reply({sessionId:process.argv[3]==='legacy'?'1':String(n)})
 }
 if(method==='session/prompt'){
   const text=params.prompt[0].text
   appendFileSync(process.argv[2],text+'\\n')
   if(text==='unknown')return send({id,error:{code:-32001,message:'internal detail'}})
   if(text==='hold')return
   const chunk=(sessionId,text)=>send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
   if(n>1)chunk(String(n-1),'stale')
   chunk(params.sessionId,JSON.stringify({pid:process.pid,n,cwd}))
   reply({stopReason:'end_turn',usage:{inputTokens:n,outputTokens:2}})
 }
 })`
  )
  const pool = acpPool({ enabled: true, ...options }),
    row = {}
  t.after(async () => {
    await pool.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const launch = async (
    taskId: string | undefined,
    text = 'hello',
    signal = AbortSignal.timeout(10000),
    profile?: AcpProfile
  ) => {
    const result = await pool.run(
      row,
      taskId,
      { file: process.execPath, args: [file, journal, mode] },
      { handoffPrompt: text, signal, profile }
    )
    assert(result.rawResponse)
    return JSON.parse(result.rawResponse)
  }
  return { pool, launch, sent: async () => (await readFile(journal, 'utf8')).trim().split('\n') }
}
test('ACP reuses one process per task with distinct sessions, releases workspaces, discards on revocation', async (t) => {
  const { launch, pool } = await fixture(t)
  const a = await launch('task'),
    b = await launch('task'),
    other = await launch('different')
  assert.equal(a.pid, b.pid)
  assert.notEqual(a.pid, other.pid)
  assert.notEqual(a.cwd, b.cwd)
  assert.equal(b.n, 2)
  await assert.rejects(stat(a.cwd), { code: 'ENOENT' })
  pool.retain(() => false)
  const fresh = await launch('task')
  assert.notEqual(fresh.pid, a.pid)
  await pool.close()
  await assert.rejects(stat(path.dirname(fresh.cwd)), { code: 'ENOENT' })
  await assert.rejects(launch('task'), /关闭/)
})
test('ACP serializes only within a connection, never sends two simultaneous turns down one pipe', async (t) => {
  const { launch } = await fixture(t)
  const [one, two] = await Promise.all([launch('same'), launch('same')])
  assert.notEqual(one.pid, two.pid)
})
test('ACP fallback occurs only before submission if the server recycles a session id', async (t) => {
  const { launch, sent } = await fixture(t, {}, 'legacy')
  const a = await launch('task', 'a'),
    b = await launch('task', 'b')
  assert.notEqual(a.pid, b.pid)
  assert.deepEqual(await sent(), ['a', 'b'])
})
test('ACP keeps structured post-submit failures and timeouts uncertain without replay', async (t) => {
  const { launch, sent } = await fixture(t)
  await launch('scope', 'first')
  await assert.rejects(launch('scope', 'unknown'), {
    code: 'ACP_RPC_ERROR',
    rpcCode: -32001,
    submitted: true,
  })
  await launch('scope', 'next')
  await assert.rejects(launch('scope', 'hold', AbortSignal.timeout(700)), {
    code: 'ACP_TIMEOUT',
    submitted: true,
  })
  assert.deepEqual(await sent(), ['first', 'unknown', 'next', 'hold'])
})
test('ACP opt-out and calls without trusted task id keep single-use process isolation', async (t) => {
  const { launch } = await fixture(t, { enabled: false })
  assert.notEqual((await launch('one')).pid, (await launch('one')).pid)
  const second = await fixture(t)
  assert.notEqual((await second.launch(undefined)).pid, (await second.launch(undefined)).pid)
})

test('ACP evicts the least recently idle process, keeping new and recently reused leases', async (t) => {
  const { launch } = await fixture(t, { capacity: 2 })
  await launch('a')
  await launch('b')
  assert.equal((await launch('a')).n, 2)
  await launch('c')
  assert.equal((await launch('a')).n, 3)
  assert.equal((await launch('c')).n, 2)
  assert.equal((await launch('b')).n, 1)
})

test('ACP zero capacity never caches a completed connection', async (t) => {
  const { launch } = await fixture(t, { capacity: 0 })
  assert.equal((await launch('a')).n, 1)
  assert.equal((await launch('a')).n, 1)
})

test('ACP shrinks the idle LRU to two under pressure and otherwise retains for ten minutes', async (t) => {
  let rss = 0
  const { launch } = await fixture(t, { rss: () => rss })
  const timer = t.mock.method(globalThis, 'setTimeout')
  await launch('a')
  assert.ok(timer.mock.calls.some((call) => call.arguments[1] === 600000))
  await launch('b')
  await launch('c')
  assert.equal((await launch('a')).n, 2)
  rss = 381 * 1024 * 1024
  await launch('d')
  assert.equal((await launch('a')).n, 3)
  assert.equal((await launch('d')).n, 2)
  assert.equal((await launch('c')).n, 1)
})

test('ACP splits budgets only when requested, once per cold connection', async (t) => {
  const { launch } = await fixture(t)
  // Inspect scheduled budgets rather than imposing wall-time thresholds on a child process.
  const timer = t.mock.method(globalThis, 'setTimeout')
  const budgets = () =>
    timer.mock.calls.map((call) => call.arguments[1]).filter((ms) => ms === 25001 || ms === 25002)
  const profile = { model: 'model', timeoutMs: 25002, configure: async () => {} }
  const cold = { ...profile, initializeTimeoutMs: 25001 }
  await launch('a', 'first', undefined, cold)
  assert.deepEqual(budgets(), [25001, 25002])
  await launch('a', 'second', undefined, cold)
  assert.deepEqual(budgets(), [25001, 25002, 25002])
  await launch('b', 'standard', undefined, profile)
  assert.deepEqual(budgets(), [25001, 25002, 25002, 25002])
})

test('ACP cannot submit after session setup overruns its fresh deadline or the caller aborts', async (t) => {
  const { launch, sent } = await fixture(t)
  await launch('control', 'control')
  let clock = 0
  t.mock.method(performance, 'now', () => clock)
  const profile = {
    model: 'model',
    initializeTimeoutMs: 20000,
    timeoutMs: 20000,
    configure: async () => {
      clock += 20001
    },
  }
  await assert.rejects(launch('timeout', 'late', undefined, profile), {
    code: 'ACP_HANDSHAKE_TIMEOUT',
    submitted: false,
  })
  const controller = new AbortController()
  await assert.rejects(
    launch('aborted', 'cancelled', controller.signal, {
      ...profile,
      configure: async () => {
        controller.abort()
      },
    }),
    { submitted: false }
  )
  assert.deepEqual(await sent(), ['control'])
})
