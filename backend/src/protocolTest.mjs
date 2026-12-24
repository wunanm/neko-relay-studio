import { personalText, instructions } from './rules.mjs';
import { mkdir } from 'node:fs/promises';
import { projectRules, memberPrompt } from './rules.mjs';
import { writeFile } from 'node:fs/promises';
import { reflect } from './retro.mjs';
import assert from 'node:assert/strict';
import { agentPort, acpReady, budget, callLimit } from './protocol.mjs';
import { projects, retainLanes } from './projects.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'relay-acp-test-'));
try {
  const task = {
    title: 'a',
    workspacePath: path.join(tmp, 'a'),
    lanes: [{ id: 'L1', workspacePath: tmp }]
  };
  const other = { title: 'b', workspacePath: path.join(tmp, 'b') };
  const db = projects({ dataFile: path.join(tmp, 'tasks.json'), list: () => [task, other] });
  await db.run(task, { action: 'save', version: 0, text: 'A only' });
  assert.deepEqual(await db.lessons(other.workspacePath), []);
  assert.deepEqual(await db.lessons(task.workspacePath), ['A only']);
  retainLanes(task);
  task.lanes = [];
  const first=await db.run(task, {}),second=await db.run(other, {});
  assert(first&&'lanes' in first&&second&&'lanes' in second);
  assert.equal(first.lanes[0].id, 'L1');
  assert.equal(second.lanes.length, 0);
  console.log('PASS cross-project isolation, historical workspace retention');
  const base = { meeting: true, members: ['a', 'b', 'c', 'd', 'e'], maxFixes: 1 };
  assert.equal(budget(base).estimate, 11);
  assert.equal(budget({ ...base, difficulty: 'hard' }).estimate, 12);
  assert.equal(budget({ ...base, cap: 10 }).limit, 10);
  assert.equal(callLimit({ budget: budget(base) }), Infinity);
  assert.equal(callLimit({ budget: { limit: 8 } }), Infinity);
  assert.equal(callLimit({ cap: 25 }), 25);
  for (const cap of [9, -1, '10', NaN, 10.5]) assert.throws(() => budget({ ...base, cap }));
  console.log('PASS budget minimum, retry reserve, complexity and hard cap');
  const t = {
    stage: 'APPROVED',
    command: 'test',
    gptModel: 'gpt-review',
    team: {
      files: ['a'],
      calls: 19,
      fixes: 0,
      retro: true,
      events: [
        { role: '收到答复', model: 'dsh' },
        { role: '收到答复', model: 'dsh' },
        { role: '收到答复', model: 'gpt-review' },
        { role: '审查', model: 'gpt-review', note: 'password=secret' }
      ]
    }
  };
  const seen = [];
  const invoke = async ({ model=undefined, handoffPrompt }) => {
    assert.ok(!handoffPrompt.includes('secret'));
    seen.push(model);
    if (model === 'dsh') throw Error('429');
    return { rawResponse: '检查边界条件', usage: { input: 10, output: 5 } };
  };
  const saved=[];
  const opts = {
    executeModel: invoke,
    worker: invoke,
    signal: new AbortController().signal,
    save: async (r) => {
      saved.push(r);
    }
  };
  t.team.cap = 19;
  await reflect(t, opts);
  assert.equal(saved.at(-1).state, 'local');
  assert.deepEqual(seen, []);
  t.team.cap = 20;
  await reflect(t, opts);
  assert.deepEqual(seen, ['gpt-review']);
  assert.equal(saved.at(-1).candidate, '检查边界条件');
  delete t.team.cap;
  await reflect(t, opts);
  assert.deepEqual(seen, ['gpt-review', 'dsh', 'gpt-review']);
  assert.match(saved.at(-1).entries[0].status, /额度/);
  assert.equal(saved.at(-1).state, 'ready');
  const stop = new AbortController();
  await reflect(t, {
    ...opts,
    signal: stop.signal,
    save: async (r) => {
      saved.push(r);
      stop.abort();
    }
  });
  assert.equal(saved.at(-1).state, 'local');
  t.team.retro = false;
  await reflect(t, opts);
  assert.equal(seen.length, 3);
  console.log(
    'PASS no default ceiling at 19, manual limit, reviewer priority, redaction, quota fallback, cancellation and opt-out'
  );
  await mkdir(path.join(tmp, '.codex'));
  await writeFile(path.join(tmp, '.codex', 'AGENTS.md'), 'private-test');
  assert.equal(await personalText('gpt-test', tmp), 'private-test');
  assert.equal(await personalText('neko', tmp), '');
  assert.equal(await personalText('acp', tmp), '');
  assert.match(await instructions({}, 'dsh'), /团队协作约定/);
  const rulesTeam = { useRules: true, members: ['dsh', 'gpt-test', 'neko:claude-opus', 'neko'] };
  for (const [file, text] of [
    ['AGENTS.md', 'shared-style'],
    ['AGENTS.dsh.md', 'fish-only'],
    ['AGENTS.claude.md', 'claude-only']
  ])
    await writeFile(path.join(tmp, file), text);
  const rules = await projectRules(tmp, rulesTeam);
  assert.match(memberPrompt(rules, 'dsh'), /fish-only/);
  assert.match(memberPrompt(rules, 'neko:claude-opus'), /claude-only/);
  assert.doesNotMatch(memberPrompt(rules, 'neko'), /claude-only|fish-only/);
  assert.match(memberPrompt(rules, 'gpt-test'), /shared-style/);
  assert.equal(await projectRules(tmp, {}), undefined);
  await writeFile(path.join(tmp, 'AGENTS.md'), 'password=foo');
  await assert.rejects(projectRules(tmp, rulesTeam), /凭据/);
  t.team.retro = true;
  t.team.retroMode = 'auto';
  for (const [difficulty, fixes, rounds, count] of [
    ['easy', 0, [], 0],
    ['normal', 0, [], 1],
    ['hard', 0, [], 2],
    ['easy', 1, [], 2],
    ['easy', 0, [{}], 2]
  ]) {
    Object.assign(t.team, { difficulty, fixes, rounds });
    seen.length = 0;
    await reflect(t, opts);
    assert.equal(seen.length, count);
  }
  console.log(
    'PASS project rules, per-member isolation, opt-out, credential filter, automatic 0/1/team and rework escalation'
  );
  const request = {
    workspacePath: tmp,
    handoffPrompt: 'hello',
    signal: new AbortController().signal
  };
  const fn = async () => ({ rawResponse: 'ok', usage: { input: 1, output: -1 } });
  const port = agentPort({ executeModel: fn, worker: fn, neko: fn, kimi: fn });
  for (const [model, key] of [
    ['gpt-x', 'codex'],
    ['dsh', 'dsh'],
    ['neko:claude', 'antigravity'],
    ['kimi', 'moonshot']
  ]) {
    const a = await port({ ...request, model });
    assert.equal(a.provider, key);
    assert.equal(a.usage, undefined);
  }
  process.env.RELAY_ACP_EXE = process.execPath;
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
  send({id:3,result:{stopReason:'end_turn',usage:{inputTokens:7,outputTokens:2}}});
 }
});
`
  ]);
  assert.ok(acpReady());
  const result = await port({ ...request, model: 'acp' });
  assert.equal(result.rawResponse, 'one二');
  assert.deepEqual(result.usage, { input: 7, output: 2 });
  await assert.rejects(port({ ...request, model: 'acp', signal: AbortSignal.abort() }));
  await assert.rejects(
    port({ ...request, model: 'acp', handoffPrompt: 'hang', signal: AbortSignal.timeout(800) }),
    /timeout/i
  );
  console.log(
    'PASS adapter routing, ACP subprocess handshake, permission refusal, chunks, usage, cancellation and timeout'
  );
} finally {
  await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
}
