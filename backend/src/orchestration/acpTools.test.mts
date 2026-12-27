import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { prepareAcpFiles } from '../acpFiles.mts'
import { toolMessage } from '../acpJson.mts'
import { channelDirectory } from './drivers/channelMembers.mts'
import { cli as claude } from './drivers/claude/cli.mts'
import { kimiCliAgents } from './drivers/kimi/acp.mts'
import { prepareKimi } from './drivers/kimi/profile.mts'
import { readDecision, relayTool } from './drivers/relayTool.mts'
import { acpBinding } from './drivers/shared/acpBinding.mts'
import { acpTransport, type Consultation } from './drivers/shared/acpTransport.mts'
import { buildCli } from './drivers/shared/cli.mts'
import { fixture as orchestrationFixture, tasks, waitFor } from './fixture.mts'
import { hasMemberConsent } from './memberConsent.mts'

const mock = String.raw`const {readFileSync,writeFileSync,appendFileSync}=require('node:fs')
const path=require('node:path')
const [journal,mode]=process.argv.slice(2)
const log=(...v)=>appendFileSync(journal,JSON.stringify(v)+'\n')
const send=v=>console.log(JSON.stringify({jsonrpc:'2.0',...v}))
let cwd,server,seq=0,caps,answer
const pending=new Map()
function call(method,params={}){
 const id='host.'+(++seq)
 return new Promise(resolve=>{pending.set(id,resolve);send({id,method,params})})
}
const sessionId='one'
const data={action:'done',text:'ready',to:'',question:'',options:[]}
const rpc=(method,params)=>call(method,{sessionId,...params})
const update=(sessionUpdate,props)=>send({method:'session/update',params:{sessionId,update:{sessionUpdate,...props}}})
const note=text=>update('agent_message_chunk',{content:{type:'text',text}})
async function file(prompt){
 const target=path.join(cwd,'src','one.ts')
 const contents=readFileSync(target)
 log('blank',contents.every(v=>v===32))
 const read=await rpc('fs/read_text_file',{path:target,line:2,limit:1})
 log('read',read.result?.content)
 const permit=(kind,file)=>rpc('session/request_permission',{toolCall:{kind,locations:[{path:file}]},options:[{kind:'allow_always',optionId:'all'},{kind:'allow_once',optionId:'one'}]})
 log('permission',(await permit('edit',target)).result?.outcome,(await permit('execute',target)).result?.outcome,(await permit('edit','notes.md')).result?.outcome)
 if(prompt==='direct'){writeFileSync(target,'untrusted');return}
 const res=await rpc('fs/writeTextFile',{path:target,content:'updated'})
 log('write',!!res.result)
 log('reread',(await rpc('fs/readTextFile',{path:'src/one.ts'})).result?.content)
 log('reference',(await rpc('fs/read_text_file',{path:'notes.md'})).result?.content)
 if(prompt==='wait')log('pending')
 if(prompt==='escape')log('deny',!!(await rpc('fs/write_text_file',{path:'../private.txt',content:'bad'})).error)
 if(prompt==='reference')log('deny',!!(await rpc('fs/write_text_file',{path:'notes.md',content:'bad'})).error)
 if(prompt==='session')log('deny',!!(await rpc('fs/readTextFile',{sessionId:'other',path:target})).error)
 if(prompt==='terminal')log('deny',!!(await rpc('terminal/create',{command:'never'})).error)
 if(prompt==='race')send({id:'late',method:'fs/writeTextFile',params:{sessionId,path:target,content:'late'}})
 if(prompt==='wait')await new Promise(()=>{})
}
async function relay(prompt){
 if(prompt==='fenced'){
  note(String.fromCharCode(96).repeat(3)+'json\n'+JSON.stringify(data)+'\n'+String.fromCharCode(96).repeat(3))
  update('tool_call',{toolCallId:'fake',title:'submit_relay',rawInput:data})
  return
 }
 let n=0
 const mcp=async(method,params={})=>{
  const requestId=String(++n)
  if(server.type==='acp'){
    const _meta={'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{},'io.modelcontextprotocol/clientInfo':{name:'driver',version:'1'}}
    return (await rpc('mcp/message',{serverId:server.serverId,requestId,method,params:{...params,_meta}})).result
  }
  const post=extra=>fetch(server.url,{method:'POST',headers:{'content-type':'application/json',authorization:server.headers[0].value,...extra},body:JSON.stringify({jsonrpc:'2.0',id:requestId,method,params})})
  if(n===1){
    log('loop',new URL(server.url).hostname,new URL(server.url).search,(await post({authorization:'no'})).status,(await post({origin:'https://invalid.example'})).status,(await fetch(server.url,{headers:{authorization:server.headers[0].value}})).status)
  }
  return (await post({})).json()
 }
 if(server.type==='http')log('init',(await mcp('initialize',{protocolVersion:'2025-11-25'})).result.protocolVersion)
 else log('discover',(await mcp('server/discover')).result.supportedVersions)
 if(prompt==='files'||prompt==='badfile'){
   const list=(await mcp('tools/list')).result.tools.map(x=>x.name)
   const read=await mcp('tools/call',{name:'read_text_file',arguments:{path:'notes.md'}})
   log('files',list,read.result.content[0].text)
   await mcp('tools/call',{name:'write_text_file',arguments:{path:'src/one.ts',content:'via-mcp'}})
   if(prompt==='badfile')await mcp('tools/call',{name:'write_text_file',arguments:{path:'notes.md',content:'bad'}})
   return
 }
 log('tool',(await mcp('tools/list')).result.tools.map(x=>[x.name,x.inputSchema.required.length]))
 const give=()=>mcp('tools/call',{name:'submit_relay',arguments:prompt==='invalid'?{...data,extra:1}:data})
 log('receipt',!!(await give()).result)
 if(prompt==='duplicate')log('duplicate',!!(await give()).error)
 if(prompt==='conflict')note(JSON.stringify({...data,action:'next'}))
}
require('node:readline').createInterface({input:process.stdin}).on('line',async line=>{
 const frame=JSON.parse(line)
 const {id,method,params}=frame
 if(!method){pending.get(id)?.(frame);pending.delete(id);return}
 const reply=result=>send({id,result})
 if(method==='initialize'){
   caps=params.clientCapabilities
   reply({protocolVersion:1,agentCapabilities:{mcpCapabilities:{[mode]:true}}})
 }
 if(method==='session/new'){
   cwd=params.cwd;server=params.mcpServers[0]
   log('new',process.pid,server?.type||null,caps)
   if(params._meta?.claudeCode)log('limits',params._meta.claudeCode.options.tools,params._meta.claudeCode.options.settingSources,params._meta.claudeCode.options.strictMcpConfig,params._meta.claudeCode.options.allowedTools)
   reply({sessionId,models:{currentModelId:process.argv[4]||'test'}})
 }
 if(method==='session/prompt'){
   const prompt=params.prompt[0].text
   log('prompt',prompt)
   if(server)await relay(prompt)
   else if(prompt==='chat')note('normal')
   else await file(prompt)
   reply({stopReason:prompt==='cancel'?'cancelled':'end_turn',usage:{inputTokens:3,outputTokens:5}})
 }
})
`
async function fixture(t: TestContext, mode = 'acp') {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'neko-capabilities-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  const entry = path.join(dir, 'driver.cjs'),
    journal = path.join(dir, 'calls.txt'),
    shadowRoot = path.join(dir, 'shadow')
  const target = path.join(shadowRoot, 'src', 'one.ts')
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(entry, mock)
  await writeFile(target, 'first\r\nsecond\r\n')
  await writeFile(path.join(shadowRoot, 'notes.md'), 'read only')
  await writeFile(path.join(shadowRoot, 'private.txt'), 'outside grant')
  await writeFile(journal, '')
  const transport = acpTransport({
    source: 'native',
    discover: async () => ({
      modes: ['native', 'relay'],
      async prepare() {
        return {
          file: process.execPath,
          args: [entry, journal, mode],
          env: { SystemRoot: process.env.SystemRoot },
        }
      },
    }),
  })
  t.after(() => transport.close())
  const audit: unknown[][] = []
  const grant = {
    shadowRoot,
    writeScope: ['src/one.ts'],
    references: ['notes.md'],
    byteLimit: 4096,
    report: (...args: unknown[]) => {
      audit.push(args)
    },
  }
  const log = () => readFile(journal, 'utf8')
  let binds = 0
  const run = (prompt: string, overrides: Partial<Consultation> = {}) =>
    transport.run({
      scope: 'scope',
      model: 'test',
      signal: AbortSignal.timeout(14000),
      prompt,
      canSubmit() {
        binds++
        return true
      },
      tools: { mode: 'relay' },
      ...overrides,
    })
  const native = (prompt: string, extra: Partial<Consultation> = {}) =>
    run(prompt, { tools: { mode: 'native', grant }, ...extra })
  return {
    transport,
    run,
    native,
    target,
    shadowRoot,
    audit,
    grant,
    log,
    binds: () => binds,
    dir,
    entry,
    journal,
  }
}
for (const mode of ['acp', 'http']) {
  test(`ACP / one negotiated ${mode} relay tool. No session reuse or text fallback`, async (t) => {
    const f = await fixture(t, mode)
    assert.equal((await f.run('chat', { tools: undefined }))?.summary, 'normal')
    const answer = await f.run('receipt')
    assert.equal(answer?.status, 'succeeded', await f.log())
    assert.equal(readDecision(answer ?? {})?.text, 'ready')
    assert.deepEqual(answer?.usage, { input: 3, output: 5 })
    for (const bad of ['duplicate', 'conflict', 'invalid', 'fenced']) {
      const invalid = await f.run(bad)
      assert.equal(invalid?.status, 'unknown', bad)
      assert.equal(invalid?.reason, 'ACP_INVALID_RELAY')
    }
    const journal = await f.log()
    assert.match(journal, /"submit_relay",5/)
    if (mode === 'http') assert.match(journal, /127\.0\.0\.1","",403,403,405/)
    else assert.match(journal, /"discover",\["2026-07-28"\]/)
    assert.equal(new Set([...journal.matchAll(/\["new",(\d+)/g)].map((m) => m[1])).size, 6)
    assert.equal(f.binds(), 6)
    assert.doesNotMatch(journal, /Bearer /)
  })
}
test('ACP / no eligible MCP transport or revoked approval prevents prompt submission', async (t) => {
  const missing = await fixture(t, 'stdio')
  assert.equal((await missing.run('receipt'))?.reason, 'ACP_RELAY_UNAVAILABLE')
  assert.equal(missing.binds(), 0)
  const f = await fixture(t)
  assert.equal((await f.run('receipt', { canSubmit: () => false }))?.status, 'not_started')
  assert.doesNotMatch(await f.log(), /"prompt"/)
})
test('ACP / scoped file RPCs use staged content, line slicing, narrow permissions and metadata only', async (t) => {
  const f = await fixture(t)
  const result = await f.native('edit')
  const log = await f.log()
  assert.equal(result?.status, 'succeeded', log)
  assert.match(log, /"blank",true/)
  assert.match(log, /"read","second\\r\\n"/)
  assert.match(log, /"reread","updated"/)
  assert.match(log, /"reference","read only"/)
  assert.match(log, /"optionId":"one".+"cancelled".+"cancelled"/)
  assert.equal(await readFile(f.target, 'utf8'), 'updated')
  assert.deepEqual(f.audit, [
    ['read_file', 'src/one.ts', 8],
    ['write_file', 'src/one.ts', 7],
    ['read_file', 'src/one.ts', 7],
    ['read_file', 'notes.md', 9],
  ])
})
test('ACP / abort, outstanding writes, wrong session, shell, paths, and local bypass never commit', async (t) => {
  const f = await fixture(t)
  for (const bad of ['escape', 'reference', 'session', 'terminal', 'cancel', 'direct', 'race']) {
    const result = await f.native(bad)
    assert.equal(result?.status, 'unknown', `${bad}: ${JSON.stringify(result)}`)
    assert.equal(await readFile(f.target, 'utf8'), 'first\r\nsecond\r\n')
  }
  const pending = f.native('wait')
  for (let n = 0; n < 250 && !(await f.log()).includes('"pending"'); n++)
    await new Promise((resolve) => setTimeout(resolve, 20))
  assert.match(await f.log(), /"pending"/)
  f.transport.invalidate()
  assert.equal((await pending)?.status, 'unknown')
  assert.equal(await readFile(f.target, 'utf8'), 'first\r\nsecond\r\n')
  assert.equal(await readFile(path.join(f.shadowRoot, 'notes.md'), 'utf8'), 'read only')
})
test('ACP / stale files, aliases, quota, hard links and ambiguous JSON are refused', async (t) => {
  const f = await fixture(t)
  const folder = await mkdtemp(path.join(f.dir, 'visible-')),
    signal = AbortSignal.timeout(5000)
  const files = await prepareAcpFiles(f.grant, folder, signal)
  const edit = {
    title: 'WriteFile: src/one.ts',
    content: [{ type: 'diff', path: 'src/one.ts', newText: 'a' }],
  }
  assert(files.permission(edit))
  assert(!files.permission({ ...edit, title: 'Shell' }))
  assert(!files.permission({ ...edit, content: [{ type: 'diff', path: 'notes.md' }] }))
  assert(!files.permission({ ...edit, content: [{ type: 'content', path: 'src/one.ts' }] }))
  for (const name of [
    'src/../src/one.ts',
    './src/one.ts',
    'src//one.ts',
    'private.txt',
    '.git/config',
    f.target,
    '\\\\server\\share',
    'C:src/one.ts',
  ])
    await assert.rejects(files.request('fs/read_text_file', { path: name }))
  await assert.rejects(files.request('fs/write_text_file', { path: 'src/one.ts', content: 'z'.repeat(4097) }))
  await files.request('fs/write_text_file', { path: 'src/one.ts', content: 'change' })
  await writeFile(f.target, 'external')
  await assert.rejects(files.commit())
  assert.equal(await readFile(f.target, 'utf8'), 'external')
  await link(f.target, path.join(f.dir, 'other.txt'))
  const other = await mkdtemp(path.join(f.dir, 'other-'))
  await assert.rejects(prepareAcpFiles(f.grant, other, signal))
  assert.throws(() => toolMessage('{"args":{"x":1,"\\u0078":2}}'))
  assert.deepEqual(toolMessage('{"test":["abc:def",{"f":"text"}]}'), { test: ['abc:def', { f: 'text' }] })
})

test('ACP / sealed Claude adapter disables built-ins, accepts only the host relay or scoped MCP files', async (t) => {
  const f = await fixture(t)
  await writeFile(f.entry, mock.replace('process.argv.slice(2)', JSON.stringify([f.journal, 'acp'])))
  let authorized = true
  const trusted = {
    files: true,
    adapter: { file: process.execPath, entry: f.entry },
    current: () => authorized,
    verify: async () => {
      assert(authorized)
    },
  }
  let checks = 0
  const driver = buildCli(
    claude,
    {
      NEKO_CLAUDE_ENABLED: '1',
      NEKO_CLAUDE_MODEL: 'test',
      NEKO_CLAUDE_EXECUTABLE: process.execPath,
      SystemRoot: process.env.SystemRoot,
    },
    async (exe, args) => {
      assert.equal(exe, process.execPath)
      checks++
      if (args.includes('--help')) return { exitCode: 0, stdout: claude.required.join(' ') }
      assert(args.includes('auth'), 'no CLI fallback')
      return { exitCode: 0, stdout: JSON.stringify({ loggedIn: true, accountId: 'local-fixture' }) }
    },
    trusted
  )
  assert(driver?.runNative)
  t.after(() => driver.closeTransport())
  const transactions: string[] = []
  const context = { bindAccount: () => true, signal: AbortSignal.timeout(13000) }
  const native = {
    workspacePath: f.shadowRoot,
    acpGrant: f.grant,
    onThread: (id: string) => transactions.push(id),
    onEvent: () => {},
  }
  for (const prompt of ['badfile', 'files']) {
    const result: import('./native.mts').NativeStepResult = await driver.runNative({
      ...context,
      prompt,
      native,
    })
    assert.equal(result.status, prompt === 'files' ? 'succeeded' : 'unknown', await f.log())
    assert.equal(await readFile(f.target, 'utf8'), prompt === 'files' ? 'via-mcp' : 'first\r\nsecond\r\n')
  }
  const request = { ...context, kind: 'consultation', conversationScope: 'party', prompt: 'receipt' }
  const receipt = await driver.run({ ...request, tools: [relayTool] })
  assert.equal(receipt.status, 'succeeded')
  assert('toolCalls' in receipt)
  assert.equal(readDecision(receipt)?.text, 'ready')
  assert.equal((await driver.run({ ...request, tools: [structuredClone(relayTool)] })).status, 'not_started')
  assert.equal(checks, 6)
  assert.match(
    await f.log(),
    /"limits",\[\],\[\],true,\["mcp__neko__read_text_file","mcp__neko__write_text_file"\]/
  )
  assert.match(await f.log(), /"files",\["read_text_file","write_text_file"\],"read only"/)
  assert.equal(new Set(transactions).size, 2)
  assert(transactions.every((id) => id.startsWith('acp-')))
  authorized = false
  assert.equal((await driver.run({ ...request, tools: [relayTool] })).status, 'not_started')
})
async function kimiFixture(t: TestContext) {
  const f = await fixture(t, 'http')
  await mkdir(path.join(f.dir, 'credentials'))
  await writeFile(path.join(f.dir, 'credentials', 'kimi-code.json'), 'fake credentials')
  await writeFile(
    path.join(f.dir, 'config.toml'),
    '[models."kimi-code/test"]\nprovider = "managed:kimi-code"\nmodel = "test"\nmax_context_size = 10000\n'
  )
  const model = 'kimi-code/test'
  const env = {
    NEKO_KIMI_ACP: '1',
    NEKO_KIMI_ACP_EXECUTABLE: process.execPath,
    NEKO_KIMI_ACP_MODEL: model,
    NEKO_KIMI_ACP_PROFILE: f.dir,
    SystemRoot: process.env.SystemRoot,
  }
  const steps: string[] = []
  let valid = true
  const [driver] = kimiCliAgents(
    env,
    async () => 'Usage: kimi acp',
    async (...args) => {
      const program = await prepareKimi(...args)
      steps.push(args[3].match(/max_steps_per_turn = (\d+)/)?.[1] ?? 'none')
      return { ...program, args: [f.entry, f.journal, 'http', model] }
    },
    {
      files: true,
      current: () => valid,
      verify: async () => {
        assert(valid)
      },
    }
  )
  t.after(() => driver.closeTransport())
  assert.equal((await driver.prepare()).status, 'available')
  return {
    f,
    driver,
    steps,
    revoke() {
      valid = false
    },
  }
}
test('ACP / sealed Kimi Code can hand off and edit only through an approved, temporary profile', async (t) => {
  const { f, driver, steps, revoke } = await kimiFixture(t)
  const opt = channelDirectory([driver]).people[0].options[0]
  assert(opt.canRelay && !opt.canExplore)
  assert.equal(opt.requiresSpendCap, true)
  const ctx = { signal: AbortSignal.timeout(14000), bindAccount: () => true }
  const receipt = await driver.run({
    ...ctx,
    prompt: 'receipt',
    tools: [relayTool],
    kind: 'consultation',
    conversationScope: 'room',
  })
  assert.equal(receipt.status, 'succeeded', await f.log())
  assert('toolCalls' in receipt)
  assert.equal(readDecision(receipt)?.action, 'done')
  const native = { workspacePath: f.shadowRoot, acpGrant: f.grant, onThread: () => {}, onEvent: () => {} }
  assert(driver.runNative)
  assert.equal((await driver.runNative({ ...ctx, native, prompt: 'edit' })).status, 'succeeded')
  assert.equal(await readFile(f.target, 'utf8'), 'updated')
  assert.equal(
    (await driver.runNative({ ...ctx, native: { ...native, acpGrant: undefined }, prompt: 'edit' })).status,
    'not_started'
  )
  revoke()
  assert.equal((await driver.runNative({ ...ctx, native, prompt: 'edit' })).status, 'not_started')
  assert.deepEqual(steps, ['3', '12'])
})

test('ACP / a stable seat cannot inherit project authority after rebinding or switching the driver', () => {
  const cli = {
    agentId: 'claude',
    modelId: 'test',
    providerId: 'anthropic',
    explicit: true,
    connection: { connectionId: 'cli', configVersion: '1', accountKey: 'one' },
  }
  const trusted = { ...cli, acpFiles: true }
  const stamp = acpBinding(trusted)
  assert(stamp)
  const prior = { authorizedApis: ['claude'] }
  const grant = { ...prior, acpBindings: { claude: stamp } }
  assert(hasMemberConsent(grant, trusted))
  assert(!hasMemberConsent(grant, cli))
  assert(!hasMemberConsent(prior, trusted))
  assert(!hasMemberConsent(grant, { ...trusted, current: () => false }))
  assert(!hasMemberConsent(grant, { ...trusted, modelId: 'another' }))
  assert(!hasMemberConsent(grant, { ...trusted, connection: { ...cli.connection, accountKey: null } }))
  assert(!hasMemberConsent(grant, { ...trusted, connection: { ...cli.connection, configVersion: '2' } }))
  assert(hasMemberConsent(prior, cli))
})

test('ACP / desktop consent, native orchestration, host checks and pending merge stay bound to the same project', async (t) => {
  const f = await fixture(t)
  const payload = 'export const enabled = true\n'
  await writeFile(
    f.entry,
    mock
      .replace('process.argv.slice(2)', JSON.stringify([f.journal, 'acp']))
      .replace("if(prompt==='files'||prompt==='badfile')", "if(prompt.includes('read_text_file'))")
      .replace("'via-mcp'", JSON.stringify(payload))
  )
  const plan = {
    strategy: 'team',
    deliverable: 'project',
    taskType: 'integration',
    difficulty: 'medium',
    why: '指定文件配置',
    acceptance: ['导出 enabled 为 true'],
    steps: [{ slot: 1, duty: 'developer', files: ['src/one.ts'], goal: '导出配置开关', after: [] }],
  }
  let planners = 0
  const driver = buildCli(
    claude,
    {
      NEKO_CLAUDE_ENABLED: '1',
      NEKO_CLAUDE_MODEL: 'test',
      NEKO_CLAUDE_EXECUTABLE: process.execPath,
      SystemRoot: process.env.SystemRoot,
    },
    async (exe, args, opts) => {
      assert.equal(exe, process.execPath)
      if (args.includes('--help')) return { exitCode: 0, stdout: claude.required.join(' ') }
      if (args.includes('auth'))
        return { exitCode: 0, stdout: JSON.stringify({ loggedIn: true, accountId: 'local-fixture' }) }
      assert(args.includes('-p'))
      assert(!opts.input?.includes('outside grant'))
      planners++
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'success',
          model: 'test',
          num_turns: 1,
          result: JSON.stringify(plan),
          usage: { input_tokens: 10, output_tokens: 18 },
        }),
      }
    },
    {
      files: true,
      adapter: { file: process.execPath, entry: f.entry },
      current: () => true,
      verify: async () => {},
    }
  )
  assert(driver?.runNative)
  t.after(() => driver.closeTransport())
  assert.equal((await driver.preparePlanning(true)).status, 'available')
  let consent = false
  const stamp = acpBinding(driver)
  assert(stamp)
  const memberHub = {
    file: path.join(f.dir, 'members'),
    bind() {},
    consume(_input: object, bindings?: string[]) {
      assert.deepEqual(bindings, [stamp])
      const granted = consent
      consent = false
      return granted
    },
  }
  const { request, input, desktopProject, restart } = await orchestrationFixture(t, null, {
    localAgents: [driver],
    memberHub,
  })
  const body = {
    ...input,
    workspacePath: f.shadowRoot,
    mode: 'smart',
    command: '请修改项目配置，对照说明在 src/one.ts 导出 enabled 为 true',
    planning: {
      engineering: true,
      native: true,
      proposeFiles: true,
      files: ['src/one.ts'],
      references: ['notes.md'],
    },
    selection: { candidates: ['claude'] },
    team: { mode: 'fixed', roles: { claude: 'developer' }, size: 1, parallelism: 1, alternates: [] },
    budgets: { maxCalls: 8 },
  }
  await request(tasks, body, 403)
  assert.equal(planners, 0)
  assert.equal(await f.log(), '')
  consent = true
  const { task } = await request(tasks, { ...body, idempotencyKey: 'authorized' }, 201)
  assert(!consent)
  const route = `${tasks}/${task.id}`
  const pending = await waitFor(request, route, 'awaiting_approval', 20000)
  assert.deepEqual(pending.orchestration.acpFileMembers, ['claude'])
  assert(!('acpBindings' in pending.orchestration))
  assert(!JSON.stringify(pending).includes(stamp))
  assert.equal(planners, 1)
  assert.equal(await f.log(), '')
  const approve = {
    expectedUpdatedAt: pending.updatedAt,
    idempotencyKey: 'grant',
    decision: 'approve',
    gate: 'plan',
    planVersion: pending.orchestration.planVersion,
    planHash: pending.orchestration.planHash,
  }
  await request(`${route}/approval`, approve, 403)
  const original = { ...driver.connection }
  for (const change of [{ configVersion: 'other' }, { accountKey: 'other' }]) {
    Object.assign(driver.connection, change)
    await assert.rejects(
      desktopProject({
        action: 'approval',
        id: task.id,
        body: { ...approve, idempotencyKey: Object.keys(change)[0] },
      }),
      { code: 'MEMBER_CONSENT' }
    )
    assert.equal(await f.log(), '')
    assert.equal((await request(route)).task.orchestration.status, 'awaiting_approval')
    Object.assign(driver.connection, original)
  }
  await desktopProject({ action: 'approval', id: task.id, body: approve })
  const ready = await waitFor(request, route, 'awaiting_merge_approval', 30000)
  assert.equal(planners, 1, 'no command-line fallback during the edit')
  assert.equal(ready.orchestration.documents['src/one.ts'], payload)
  const writer = ready.orchestration.invocations.at(-1)
  assert.equal(writer.agentId, 'claude')
  assert.equal(writer.effectivePermissions.exec, 'native')
  assert.deepEqual(writer.effectivePermissions.readScopes.sort(), ['notes.md', 'src/one.ts'])
  assert.deepEqual(writer.effectivePermissions.writeScopes, ['src/one.ts'])
  assert.deepEqual(writer.effectivePermissions.toolClasses, ['read', 'edit'])
  assert.equal(writer.effectivePermissions.network, false)
  assert.match(writer.native.threadId, /^acp-/)
  const { ledger } = await request(`${route}/ledger`)
  const receipt = ledger.find((row: { invocationId: string }) => row.invocationId === writer.id)
  assert.equal(receipt?.inputTokens, 3)
  assert.equal(receipt?.outputTokens, 5)
  const journal = await f.log()
  assert.match(journal, /"files",\["read_text_file","write_text_file"\],"read only"/)
  assert.doesNotMatch(journal, /outside grant/)
  // Even an explicitly confirmed rename must not reach an ACP writer.
  plan.steps[0].files.push('src/new.ts')
  consent = true
  const rename = await request(
    tasks,
    {
      ...body,
      idempotencyKey: 'rename',
      planning: {
        ...body.planning,
        proposeFiles: false,
        files: plan.steps[0].files,
        fileOps: [{ kind: 'rename', from: 'src/one.ts', to: 'src/new.ts' }],
      },
    },
    201
  )
  const unsafe = await waitFor(request, `${tasks}/${rename.task.id}`, 'awaiting_approval', 20000)
  await assert.rejects(
    desktopProject({
      action: 'approval',
      id: rename.task.id,
      body: {
        ...approve,
        expectedUpdatedAt: unsafe.updatedAt,
        idempotencyKey: 'rename-grant',
        planHash: unsafe.orchestration.planHash,
        planVersion: unsafe.orchestration.planVersion,
        confirmFileOps: true,
      },
    }),
    { code: 'NATIVE_UNAVAILABLE' }
  )
  assert.equal(await f.log(), journal)
  await restart()
  const recovered = (await request(route)).task
  assert.equal(recovered.orchestration.status, 'awaiting_merge_approval')
  assert.equal(recovered.orchestration.documents['src/one.ts'], payload)
  assert.deepEqual((await request(`${route}/ledger`)).ledger, ledger)
  assert.equal(await f.log(), journal)
  assert.equal(await readFile(f.target, 'utf8'), 'first\r\nsecond\r\n')
  assert.equal(await readFile(path.join(f.shadowRoot, 'notes.md'), 'utf8'), 'read only')
  assert.equal(await readFile(path.join(f.shadowRoot, 'private.txt'), 'utf8'), 'outside grant')
})

test('ACP / metered Kimi engineering requires a separately verified quota and provider spend limit', async (t) => {
  const { f, driver, steps } = await kimiFixture(t)
  const description = {
    strategy: 'team',
    deliverable: 'project',
    taskType: 'integration',
    difficulty: 'medium',
    why: '一人编辑，一人核对',
    acceptance: ['更新配置'],
    steps: [
      { slot: 1, duty: 'developer', files: ['src/one.ts'], goal: '更新配置', after: [] },
      { slot: 2, duty: 'reviewer', files: [], goal: '核对', after: [1] },
    ],
  }
  let planned = 0
  const reviewer = {
    agentId: 'reviewer',
    modelId: 'fixture',
    providerId: 'fixture',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run({ kind }: { kind: string }) {
      if (kind === 'planner') planned++
      assert(['planner', 'review'].includes(kind))
      return {
        status: 'succeeded',
        summary: kind === 'planner' ? JSON.stringify(description) : 'PASS',
        usage: { input: 4, output: 3 },
      }
    },
  }
  const now = Date.now()
  const cap = {
    capId: 'test-only',
    amount: 1,
    currency: 'CNY',
    enforcement: 'gateway',
    source: 'fixture',
    verificationMethod: 'test',
    verifiedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 240000).toISOString(),
  }
  const allowedKinds = ['unknown_quota', 'unknown_cost']
  const { connection, modelId, providerId } = driver
  let live = true
  const memberHub = {
    file: path.join(f.dir, 'members'),
    bind() {},
    consume() {
      return true
    },
  }
  const { request, input, desktopProject } = await orchestrationFixture(
    t,
    {
      accounts: [{ ...connection, providerId }],
      allowedKinds,
      verifyGrant(_db, scope, kind, capId) {
        assert.deepEqual(scope.connection, connection)
        assert.deepEqual(scope.resourceKeys, [modelId])
        assert.equal(scope.providerId, providerId)
        const authorized =
          live && (kind === 'unknown_quota' || (kind === 'unknown_cost' && capId === cap.capId))
        return { authorized, providerSpendCap: cap }
      },
    },
    { localAgents: [reviewer, driver], memberHub }
  )
  const { agents } = await request('orchestration/registry')
  assert.equal(
    agents.find((entry: { agentId: string }) => entry.agentId === 'kimi-code').requiresSpendCap,
    true
  )
  for (const mode of ['no verifier policy', 'no cost grant', 'expired', 'authorized']) {
    const submission = {
      ...input,
      workspacePath: f.shadowRoot,
      mode: 'smart',
      command: '按指定计划更新开关并复核',
      idempotencyKey: mode,
      unknownResources: { grantsAllowed: true, allowedKinds },
      planning: {
        engineering: true,
        native: true,
        proposeFiles: true,
        files: ['src/one.ts'],
        references: ['notes.md'],
      },
      selection: { candidates: ['reviewer', 'kimi-code'] },
      team: {
        mode: 'fixed',
        roles: { 'kimi-code': 'developer', reviewer: 'reviewer' },
        size: 2,
        parallelism: 1,
        alternates: [],
      },
      budgets: { maxCalls: 8 },
    }
    if (mode === 'no verifier policy') {
      await request(tasks, { ...submission, unknownResources: undefined }, 403)
      assert.equal(planned, 0)
      assert.equal(await f.log(), '')
      continue
    }
    const { task } = await request(tasks, submission, 201)
    const route = `${tasks}/${task.id}`
    const pending = await waitFor(request, route, 'awaiting_approval', 18000)
    let expectedUpdatedAt = pending.updatedAt
    assert.equal(pending.orchestration.assignments.work1, 'kimi-code')
    for (const kind of mode === 'no cost grant' ? ['unknown_quota'] : allowedKinds) {
      const grant = await request(`${route}/grants`, {
        expectedUpdatedAt,
        kind,
        idempotencyKey: kind,
        providerId,
        connection,
        resourceKeys: [modelId],
        reason: '模拟限额',
        limits: { maxCalls: 1, maxWallMs: 60000 },
        expiresAt: new Date(now + 180000).toISOString(),
        capId: cap.capId,
      })
      expectedUpdatedAt = grant.task.updatedAt
    }
    live = mode !== 'expired'
    await desktopProject({
      action: 'approval',
      id: task.id,
      body: {
        expectedUpdatedAt,
        idempotencyKey: 'approve',
        decision: 'approve',
        gate: 'plan',
        planVersion: pending.orchestration.planVersion,
        planHash: pending.orchestration.planHash,
      },
    })
    if (mode !== 'authorized') {
      const blocked = await waitFor(request, route, 'blocked', 18000)
      assert.equal(blocked.orchestration.blockedReason, 'UNKNOWN_RESOURCE_BLOCKED')
      assert.equal(await f.log(), '')
      live = true
      continue
    }
    const ready = await waitFor(request, route, 'awaiting_merge_approval', 30000)
    assert.equal(ready.orchestration.documents['src/one.ts'], 'updated')
    const writer = ready.orchestration.invocations.find((c: { agentId: string }) => c.agentId === 'kimi-code')
    assert.equal(writer.grantIds.length, 2)
    assert.deepEqual(writer.effectivePermissions.toolClasses, ['read', 'edit'])
    assert.deepEqual(steps, ['12'])
    assert.match(await f.log(), /"reference","read only"/)
    assert.equal(await readFile(f.target, 'utf8'), 'first\r\nsecond\r\n')
  }
})
