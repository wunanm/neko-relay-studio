import { personalText, instructions } from './rules.mjs'
import { mkdir } from 'node:fs/promises'
import { projectRules, memberPrompt } from './rules.mjs'
import { writeFile } from 'node:fs/promises'
import * as retro from './retro.mjs'
import assert from 'node:assert/strict'
import { acpText, acpReady, budget, callLimit } from './protocol.mjs'
import { projects } from './projects.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tmp = await mkdtemp(path.join(os.tmpdir(), 'relay-acp-test-'))
try {
  const task = {
    title: 'a',
    workspacePath: path.join(tmp, 'a'),
    lanes: [{ id: 'L1', workspacePath: tmp }],
  }
  const other = { title: 'b', workspacePath: path.join(tmp, 'b') }
  const db = projects({ dataFile: path.join(tmp, 'tasks.json'), list: () => [task, other] })
  await db.memory(task.workspacePath, { action: 'save', version: 0, text: 'A only' }, task)
  assert.deepEqual(await db.lessons(other.workspacePath), [])
  assert.deepEqual(await db.lessons(task.workspacePath), ['A only'])
  assert.equal('run' in db, false)
  const unsupported = { action: 'archive', laneId: 'L1' }
  assert.throws(() => db.memory(task.workspacePath, unsupported, task), {
    status: 400,
  })
  const first = await db.memory(task.workspacePath, { action: 'list' }, task)
  const second = await db.memory(other.workspacePath, { action: 'list' }, other)
  assert.equal(first.notes[0].text, 'A only')
  assert.equal(second.notes.length, 0)
  assert.equal(task.lanes[0].id, 'L1')
  console.log('PASS cross-project isolation and no historical workspace mutations')
  const legacyLimit = (value: { budget: object; cap?: number }) => callLimit(value)
  const base = { meeting: true, members: ['a', 'b', 'c', 'd', 'e'], maxFixes: 1 }
  assert.equal(budget(base).estimate, 11)
  assert.equal(budget({ ...base, difficulty: 'hard' }).estimate, 12)
  assert.equal(budget({ ...base, cap: 10 }).limit, 10)
  assert.equal(legacyLimit({ budget: budget(base) }), Infinity)
  assert.equal(legacyLimit({ budget: { limit: 8 } }), Infinity)
  assert.equal(callLimit({ cap: 25 }), 25)
  for (const cap of [9, -1, '10', NaN, 10.5])
    assert.throws(() => Reflect.apply(budget, undefined, [{ ...base, cap }]))
  console.log('PASS budget minimum, retry reserve, complexity and hard cap')
  assert.equal('reflect' in retro, false)
  const reviews = [
    { stage: 'APPROVED', reviewNote: 'Good review' },
    { stage: 'APPROVED', reviewNote: 'password=secret' },
    { stage: 'APPROVED', reviewNote: 'Bearer abcdef' },
    { stage: 'APPROVED', reviewNote: 'api_key: confidential' },
    { stage: 'APPROVED', reviewNote: 'sk-proj-abcdefghijklm' },
    { stage: 'APPROVED', reviewNote: '-----BEGIN RSA PRIVATE KEY-----' },
    { stage: 'IN_REVIEW', reviewNote: 'Unapproved' },
  ].map((row) => ({ ...task, ...row, team: { calls: 19, retro: true } }))
  const historical = projects({
    dataFile: path.join(tmp, 'history.json'),
    list: () => structuredClone(reviews),
  })
  assert.deepEqual(await historical.lessons(task.workspacePath), ['Good review'])
  for (const row of reviews.slice(1, -1))
    await assert.rejects(
      db.memory(task.workspacePath, { action: 'save', version: 1, text: row.reviewNote }, task),
      { status: 400 }
    )
  await assert.rejects(db.memory(task.workspacePath, { action: 'save', version: 1, text: 'A only' }, task), {
    status: 409,
  })
  await assert.rejects(
    db.memory(task.workspacePath, { action: 'forget', version: 0, id: first.notes[0].id }, task),
    { status: 409 }
  )
  await db.memory(task.workspacePath, { action: 'forget', version: 1, id: first.notes[0].id }, task)
  assert.deepEqual(await db.lessons(task.workspacePath), [])
  assert.deepEqual(await historical.lessons(task.workspacePath), ['Good review'])
  console.log('PASS read-only reviews, opt-in project memory, credential filtering and stale edits')
  await mkdir(path.join(tmp, '.codex'))
  await writeFile(path.join(tmp, '.codex', 'AGENTS.md'), 'private-test')
  assert.equal(await personalText('gpt-test', tmp), 'private-test')
  assert.equal(await personalText('neko', tmp), '')
  assert.equal(await personalText('acp', tmp), '')
  assert.match(await instructions({}, 'dsh'), /团队协作约定/)
  const rulesTeam = { useRules: true, members: ['dsh', 'gpt-test', 'neko:claude-opus', 'neko'] }
  for (const [file, text] of [
    ['AGENTS.md', 'shared-style'],
    ['AGENTS.dsh.md', 'fish-only'],
    ['AGENTS.claude.md', 'claude-only'],
  ])
    await writeFile(path.join(tmp, file), text)
  const rules = await projectRules(tmp, rulesTeam)
  assert.match(memberPrompt(rules, 'dsh'), /fish-only/)
  assert.match(memberPrompt(rules, 'neko:claude-opus'), /claude-only/)
  assert.doesNotMatch(memberPrompt(rules, 'neko'), /claude-only|fish-only/)
  assert.match(memberPrompt(rules, 'gpt-test'), /shared-style/)
  assert.equal(await projectRules(tmp, {}), undefined)
  await writeFile(path.join(tmp, 'AGENTS.md'), 'password=foo')
  await assert.rejects(projectRules(tmp, rulesTeam), /凭据/)
  console.log('PASS project rules, per-member isolation, opt-out and credential filter')
  const request = {
    workspacePath: tmp,
    handoffPrompt: 'hello',
    onDelta: () => {},
    signal: new AbortController().signal,
  }
  process.env.RELAY_ACP_EXE = process.execPath
  process.env.RELAY_ACP_ARGS = JSON.stringify([
    '-e',
    `
const send=m=>console.log(JSON.stringify({jsonrpc:'2.0',...m}));
require('readline').createInterface({input:process.stdin}).on('line',line=>{
 const {method,id,params,result}=JSON.parse(line);
 if(method==='initialize'&&params.protocolVersion===1)send({id,result:{protocolVersion:1}});
 if(method==='session/new'&&params.cwd)send({id,result:{sessionId:'s'}});
 if(method==='session/prompt'&&params.prompt[0].text==='hello')send({method:'session/request_permission',id:99,params:{}});
 if(id===99&&result.outcome.outcome==='cancelled'){
  for(const text of ['one','二'])send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
  send({id:3,result:{stopReason:'end_turn',usage:{inputTokens:7,outputTokens:process.argv[1]==='invalid'?-1:2}}});
 }
});
`,
  ])
  assert.ok(acpReady())
  const result = await acpText({ ...request, model: 'acp' })
  assert.equal(result.rawResponse, 'one二')
  assert.deepEqual(result.usage, { input: 7, output: 2 })
  const invalid = await acpText({
    ...request,
    program: { file: process.execPath, args: [...JSON.parse(process.env.RELAY_ACP_ARGS), 'invalid'] },
  })
  assert.equal(invalid.rawResponse, 'one二')
  assert.equal(invalid.usage, undefined)
  await assert.rejects(acpText({ ...request, model: 'acp', signal: AbortSignal.abort() }))
  await assert.rejects(
    acpText({ ...request, model: 'acp', handoffPrompt: 'hang', signal: AbortSignal.timeout(800) }),
    /timeout/i
  )
  console.log('PASS ACP subprocess handshake, permission refusal, chunks, usage, cancellation and timeout')
} finally {
  await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
}
