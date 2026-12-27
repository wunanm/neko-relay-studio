import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { kimiCliAgents } from './drivers/kimi/acp.mts'
import { prepareKimi } from './drivers/kimi/profile.mts'
import { channelDirectory } from './drivers/channelMembers.mts'

const key = 'kimi-code/test-model'
const sample = [
  '[models."kimi-code/test-model"]',
  'provider = "managed:kimi-code"',
  'model = "test-model"',
  'max_context_size = 131072',
  '[providers.extra]',
  'api_key = "do-not-forward"',
].join('\n')
const executable = process.execPath
test('Kimi Code never opts an API account into CLI access', () => {
  assert.deepEqual(kimiCliAgents({ NEKO_KIMI_ENABLED: '1', KIMI_MODEL: key, MOONSHOT_API_KEY: 'local' }), [])
  const env = {
    NEKO_KIMI_ACP: '1',
    NEKO_KIMI_ACP_EXECUTABLE: executable,
    NEKO_KIMI_ACP_PROFILE: tmpdir(),
    NEKO_KIMI_ACP_MODEL: key,
  }
  for (const edits of [
    { NEKO_NATIVE_ACP: '0' },
    { NEKO_KIMI_ACP: '0' },
    { NEKO_KIMI_ACP_EXECUTABLE: 'local' },
    { NEKO_KIMI_ACP_MODEL: 'other/test-model' },
  ])
    assert.deepEqual(kimiCliAgents({ ...env, ...edits }), [])
})
test('Kimi ACP isolates the login, disallows local RPCs, submits once, and stops on login rotation', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-kimi-test-'))
  const file = path.join(dir, 'probe.cjs')
  const log = path.join(dir, 'calls')
  const credential = path.join(dir, 'credentials', 'kimi-code.json')
  await mkdir(path.dirname(credential))
  await writeFile(credential, 'fixture')
  await writeFile(path.join(dir, 'config.toml'), sample)
  await writeFile(file, fixture)
  const env = {
    NEKO_KIMI_ACP: '1',
    NEKO_KIMI_ACP_EXECUTABLE: executable,
    NEKO_KIMI_ACP_PROFILE: dir,
    NEKO_KIMI_ACP_MODEL: key,
    MOONSHOT_API_KEY: 'not-a-key',
  }
  const [agent] = kimiCliAgents(
    env,
    async () => 'Usage: kimi acp [OPTIONS]',
    async (...args) => {
      const program = await prepareKimi(...args)
      assert.deepEqual(program.args, ['acp'])
      assert.equal(program.env.MOONSHOT_API_KEY, undefined)
      const config = await readFile(
        path.join(required(program.env.KIMI_SHARE_DIR, 'program.env.KIMI_SHARE_DIR'), 'config.toml'),
        'utf8'
      )
      assert(!config.includes('do-not-forward'))
      assert.match(config, /max_steps_per_turn = 1/)
      return { ...program, args: [file, log] }
    }
  )
  t.after(async () => {
    await agent.closeTransport()
    await rm(dir, { force: true, recursive: true, maxRetries: 3 })
  })
  assert.equal((await agent.prepare()).status, 'available')
  const [seat] = channelDirectory([agent]).people
  assert.equal(seat.id, 'kimi-code')
  assert.equal(seat.options[0].price, 'metered')
  assert.equal(seat.options[0].canRelay, false)
  let bound = 0
  const base = {
    kind: 'consultation',
    prompt: 'hi',
    signal: AbortSignal.timeout(12000),
    conversationScope: 'alpha',
    bindAccount: () => {
      bound++
      return true
    },
  }
  for (const edits of [{ tools: [{}] }, { images: ['x'] }, { kind: 'task' }, { conversationScope: '' }]) {
    assert.equal((await agent.run({ ...base, ...edits })).status, 'not_started')
  }
  for (const scope of ['alpha', 'alpha', 'beta']) {
    assert.equal((await agent.run({ ...base, conversationScope: scope })).status, 'succeeded')
  }
  await writeFile(credential, 'rotated-login')
  assert.equal((await agent.run(base)).status, 'not_started')
  assert.equal(bound, 3)
  await agent.closeTransport()
  const records = (await readFile(log, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(records.length, 3)
  assert.equal(records[0].home, records[1].home)
  assert.notEqual(records[0].home, records[2].home)
  assert.equal(await readFile(credential, 'utf8'), 'rotated-login')
  for (const entry of records) await assert.rejects(stat(entry.home), { code: 'ENOENT' })
})

const fixture =
  "const fs=require('node:fs')\nconst log=process.argv[2]\nconst send=entry=>console.log(JSON.stringify({jsonrpc:'2.0',...entry}))\nlet count=0,denied=false\nrequire('node:readline').createInterface({input:process.stdin}).on('line',line=>{\n const {id,method,params,error}=JSON.parse(line)\n const reply=result=>send({id,result})\n if(method==='initialize'){\n   if(!params.clientCapabilities.terminal||!params.clientCapabilities.fs.readTextFile)throw Error('unsafe capabilities')\n   send({method:'fs/read_text_file',params:{path:'unapproved'},id:'local'})\n   reply({protocolVersion:1})\n }\n if(id==='local'&&error?.code===-32601)denied=true\n if(method==='session/new')reply({sessionId:String(++count),models:{currentModelId:'kimi-code/test-model'}})\n if(method==='session/prompt'){\n    if(!denied||process.env.MOONSHOT_API_KEY)throw Error('untrusted runtime')\n    fs.appendFileSync(log,JSON.stringify({home:process.env.KIMI_SHARE_DIR})+'\\n')\n    send({method:'session/update',params:{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}})\n    reply({stopReason:'end_turn'})\n }\n})"
