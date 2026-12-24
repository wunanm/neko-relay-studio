import {tcpPort} from './tcpPort.mjs';
import { historyScore } from './historyScore.mjs';
import { collectHistory, assertReview } from './performance.mjs';
import { assign } from './schedule.mjs';
import { createRelayServer } from './server.mjs';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseNeko } from './agents.mjs';
import { windowsFor, snapshotLine, remainingPercent } from './limits.mjs';
import { parseDsh, teamSettings, proxyPort, checkProxy, failureReason } from './team.mjs';
import { completion } from './kimi.mjs';
import net from 'node:net';
assert.throws(() => teamSettings({ files: ['.env'] }));
assert.equal(
  teamSettings({ files: ['a.mjs'], fishReasoningEffort: 'max' }).fishReasoningEffort,
  'max'
);
assert.throws(() => teamSettings({ files: ['a.mjs'], fishReasoningEffort: 'ultra' }), /大肥鱼思考档位/);
{
  const realFetch = globalThis.fetch;
  /** @type {{enable_thinking?:boolean,reasoning_effort?:string,enable_search?:boolean}} */
  let body;
  try {
    globalThis.fetch = async (_url, init) => {
      body = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '直连答复' } }],
          usage: { prompt_tokens: 3, completion_tokens: 2 }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const direct = await completion(
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      'test-key',
      'deepseek-v4.1-flash-1214',
      { handoffPrompt: '思考测试', reasoningEffort: 'max', signal: new AbortController().signal },
      '百炼'
    );
    assert.equal(direct.rawResponse, '直连答复');
    assert.equal(body.enable_thinking, true);
    assert.equal(body.reasoning_effort, 'max');
    assert.equal(body.enable_search, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log('PASS Bailian direct enables thinking with effort and leaves web search off');
}
const roster = ['gpt-6.3-astra', 'neko', 'neko:claude-sonnet', 'dsh', 'kimi', 'acp'];
for (let mask = 1; mask < 64; mask++) {
  const members = roster.filter((_, i) => mask & (1 << i));
  const team = teamSettings({
    members,
    files: ['a.mjs'],
    meeting: true,
    worker: members[0],
    planner: members[0],
    reviewer: members.at(-1)
  });
  assert.deepEqual(team.members, members);
  assert.equal(assertReview({ team, command: 'test' }), 'easy');
}
console.log('PASS all 63 non-empty membership combinations, including default Neko and Kimi');
assert.throws(() => proxyPort(-1));
assert.match(failureReason(Error('429')), /额度/);
const proxy = net.createServer((s) => s.end());
await new Promise((r) => proxy.listen(0, '127.0.0.1', ()=>r(undefined)));
const port = tcpPort(proxy);
await checkProxy(port);
await new Promise((r) => proxy.close(r));
await assert.rejects(checkProxy(port));
console.log('PASS scope, proxy preflight, quota recognition');
assert.deepEqual(
  windowsFor({
    primary: { usedPercent: 14, windowDurationMins: 300, resetsAt: 123 },
    secondary: null
  }),
  [{ used: 14, minutes: 300, reset: 123 }]
);
assert.deepEqual(windowsFor(null), []);
assert.deepEqual(
  parseDsh(
    [
      { phase: 'step_end', usage: { inputTokens: 120, outputTokens: 7 } },
      { phase: 'step_end', usage: { inputTokens: 42, outputTokens: 3 } },
      { type: 'final', text: '完成' }
    ]
      .map((x) => JSON.stringify(x))
      .join('\n')
  ),
  { rawResponse: '完成', usage: { input: 162, output: 10 } }
);
assert.throws(() => parseDsh('{"type":"error","message":"429"}'), /quota/);
const stamp = Date.now(),
  row = JSON.stringify({
    timestamp: new Date(stamp).toISOString(),
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: 27, window_minutes: 300, resets_at: stamp / 1000 + 60 },
        secondary: { used_percent: 89, window_minutes: 10080, resets_at: stamp / 1000 - 10 }
      }
    }
  });
assert.equal(snapshotLine(row, stamp).windows.length, 1);
assert.equal(snapshotLine(row, stamp).windows[0].used, 27);
assert.equal(snapshotLine(row, stamp + 70000), undefined);
assert.equal(snapshotLine(row.replace('codex', 'other'), stamp), undefined);
assert.equal(snapshotLine('bad data'), undefined);
const result = JSON.stringify({
  event: 'result',
  result: { status: 'SUCCESS', response: '来自猫猫', usage: { input_tokens: 12, output_tokens: 7 } }
});
assert.deepEqual(parseNeko(result), { rawResponse: '来自猫猫', usage: { input: 12, output: 7 } });
assert.throws(() => parseNeko(result.replace('SUCCESS', 'ERROR')));
console.log(
  'PASS Antigravity stream results and usage, stale or mismatched quota snapshots excluded'
);
const valid = (used) => ({ used, reset: Date.now() / 1000 + 7200 });
assert.equal(remainingPercent([null, valid(22), valid(100)]), 0);
assert.equal(remainingPercent([valid(0)]), 100);
assert.equal(remainingPercent([valid(20), valid(30)]), 70);
assert.equal(
  remainingPercent([valid('10'), valid(-1), valid(101), valid(NaN), { used: 1, reset: 100 }], 100),
  null
);
assert.equal(remainingPercent(null), null);
const pool = ['gpt-6.3-astra', 'dsh', 'neko:gemini-4-neon-high'];
/** @type {{codex:{windows:object[]},neko:string,money:{coupons?:number},installed:Record<string,boolean>}} */
const testUsage = {
  codex: { windows: [valid(50)] },
  neko: 'Gemini Models\tWeekly Limit Remaining\t43%\t',
  money: { coupons: 200 },
  installed: { codex: true, dsh: true, neko: true }
};
const route = (command, usage = testUsage) => assign({ pool, command, files: ['a'] }, usage);
assert.throws(() => assign({ pool: ['kimi'], command: 'test', files: [] }, testUsage), /额度未知/);
assert.equal(
  assign({ pool, command: 'test', files: [] }, { ...testUsage, codex: { windows: [valid(60)] } })
    .planner,
  pool[2]
);
const easy = route('补测试');
assert.equal(easy.worker, 'dsh');
assert.equal(easy.planner, pool[0]);
assert.equal(easy.reviewer, pool[2]);
assert.notEqual(route('数据库迁移').worker, 'dsh');
assert.notEqual(route('补测试', { ...testUsage, money: { coupons: 0 } }).worker, 'dsh');
assert.notEqual(route('补测试', { ...testUsage, money: { coupons: 1 } }).worker, 'dsh');
assert.throws(
  () => route('test', { ...testUsage, codex: { windows: [valid(100)] }, money: {}, neko: '' }),
  /额度/
);
console.log(
  'PASS real team contribution remainingPercent, zero, expiry, mixed quotas, hard and easy assignment'
);
assert.equal(historyScore(), 0);
const good = { attempts: 20, successes: 18, reworks: 1, metered: 20, tokens: 16000 };
for (const key of [{ successes: 5 }, { reworks: 15 }, { tokens: 800000 }])
  assert.ok(historyScore(good) > historyScore({ ...good, ...key }));
assert.ok(Number.isFinite(historyScore({ attempts: NaN })));
assert.throws(
  () =>
    assertReview({
      command: '数据库迁移',
      team: { files: ['a'], reviewer: 'dsh', difficulty: 'easy' }
    }),
  /复杂/
);
assert.throws(
  () =>
    assertReview(
      {
        command: '重构',
        team: { files: ['a'], reviewer: 'neko', events: [{ role: '审查', model: 'dsh' }] }
      },
      undefined,
      true
    ),
  /复杂/
);
assert.throws(() => assign({ pool: ['dsh'], files: ['a'], command: '重构' }, testUsage), /复杂/);
const low = { ...testUsage, codex: { windows: [valid(95)] } };
assert.equal(assign({ pool, command: '架构', files: ['a'] }, low).reviewer, pool[2]);
const history = Array.from({ length: 12 }, () => ({
  stage: 'APPROVED',
  command: 'test',
  team: {
    files: ['a'],
    events: [
      { role: '调度', model: pool[2], phase: 'plan' },
      { role: '收到答复', usage: { input: 500, output: 20 } }
    ]
  }
}));
assert.equal(collectHistory(history)[0].tokens, 6240);
assert.equal(assign({ pool, command: 'test', files: ['a'] }, testUsage, history).planner, pool[2]);
console.log(
  'PASS mandatory human gate prerequisites, no DSH complex review, role history changes assignment and rework/token penalties'
);
const root = await mkdtemp(path.join(os.tmpdir(), 'relay-team-test-'));
const seen = [];
const fishEfforts = [];
const answer = (rawResponse) => ({ rawResponse });
const block = (name, body) => '<<<FILE: ' + name + '>>>\n' + body + '\n<<<END_FILE>>>';
let reviews = 0,
  builds = 0;
let interrupt = true;
const retroCalls = [];
const say = (note) => answer(JSON.stringify({ ok: true, note }));
const gate = Promise.withResolvers();
const config = {
  projectRoot: root,
  port: 0,
  env: {},
  dataFile: path.join(root, 'data/tasks.json'),
  executeModel: async ({ handoffPrompt: p, model=undefined, reasoningEffort=undefined, onDelta=undefined }) => {
    if (p.includes('鱼档位测试')) return say('只改指定文件');
    if (p.includes('流式验证')) {
      onDelta({ type: 'message_delta', textDelta: '上' });
      await Promise.race([gate.promise, wait(3000)]);
      onDelta({ type: 'message_delta', textDelta: '下' });
      return answer('上下');
    }
    if (p.includes('交互开关测试')) return answer(p.includes('<neko-ui>')?'cards':'plain');
    if (p.includes('单聊档位测试')) return answer(reasoningEffort);
    if (p.startsWith('验收后复盘')) {
      retroCalls.push(model);
      if (model === 'test-reviewer') assert.match(p, /边界检查/);
      return answer('补充边界检查和回归测试');
    }
    if (p.includes('互评验证')) {
      if (p.includes('你代表审查人')) {
        assert.match(p, /空串怎么办/);
        if (interrupt) {
          interrupt = false;
          throw Error('429');
        }
        return say('必须拒绝空串');
      }
      if (p.includes('你代表负责人')) {
        assert.match(p, /必须拒绝空串/);
        return say('采纳空串测试');
      }
      if (p.includes('独立审查人')) {
        assert.match(p, /采纳空串测试/);
        assert.match(p, /空串怎么办/);
        return say('通过');
      }
      return say('定义输入边界');
    }
    if (p.includes('双人验证') && p.includes('你代表负责人')) {
      assert.match(p, /空串怎么办/);
      return say('采纳空串测试');
    }
    if (p.includes('复用样例')) assert.ok(p.includes('保留中文提示'));
    if (p.includes('独立审查人')) {
      if (p.includes('需求：review')) {
        assert.match(p, /规则测试/);
        assert.match(p, /独立核验/);
        assert.doesNotMatch(p, /只改指定文件|团队讨论记录/);
      }
      seen.push('review');
      reviews++;
      if (reviews === 1) throw Error('429 quota exceeded');
      if (reviews === 2) return answer('{"ok":false,"note":"补充返回值"}');
      return answer('{"ok":true,"note":"已符合要求"}');
    }
    seen.push('plan');
    return answer('{"ok":true,"note":"只改指定文件"}');
  },
  executeWorker: async ({ handoffPrompt: p, reasoningEffort }) => {
    if (p.includes('单聊档位测试')) return answer(String(reasoningEffort));
    if (p.includes('鱼档位测试')) {
      fishEfforts.push(reasoningEffort);
      return answer(block('a.mjs', 'export const fish=1;'));
    }
    if (p.startsWith('验收后复盘')) {
      retroCalls.push('dsh');
      return answer('边界检查');
    }
    if (p.includes('项目讨论助手')) {
      if (p.includes('请解释')) assert.match(p,/SKILL_FIXTURE_46/);
      assert.ok(p.includes('只改指定文件'));
      assert.ok(p.includes('我的上文'));
      return { rawResponse: '讨论完成', usage: { input: 42, output: 9 } };
    }
    if (p.includes('单人验证')) {
      assert.match(p,/SKILL_FIXTURE_46/);
      if (p.includes('只输出变更文件')) return answer(block('a.mjs', 'export const test=1;'));
      return { rawResponse: '{"ok":true,"note":"只改指定文件"}', usage: { input: 20, output: 2 } };
    }
    if (p.includes('你代表执行者')) {
      if (p.includes('阻塞验证')) return answer('{"ok":false,"note":"缺少协议"}');
      if (p.includes('互评验证')) assert.match(p, /定义输入边界/);
      return say('空串怎么办');
    }
    if (/互评验证|双人验证/.test(p)) {
      assert.match(p, /采纳空串测试/);
      return answer(block('a.mjs', 'export const check=s=>s.length>0;'));
    }
    builds++;
    seen.push('build');
    if (p.includes('越界样例')) return answer(block('other.mjs', 'export const a=1;'));
    if (p.includes('语法样例')) return answer(block('a.mjs', 'export const x=;'));
    if (builds === 2) assert.ok(p.includes('补充返回值'));
    return answer(block('a.mjs', 'export const answer=' + builds + ';'));
  }
};
let server = await createRelayServer(config);
async function request(route, body, expected = 200) {
  const r = await fetch(
    'http://127.0.0.1:' + tcpPort(server) + '/api/tasks' + route,
    body
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        }
      : {}
  );
  const data = await r.json();
  assert.equal(r.status, expected, data.message);
  return data;
}
async function settle(id) {
  for (let i = 0; i < 100; i++) {
    const task = (await request('')).tasks.find((t) => t.id === id);
    if (task.stage !== 'GPT_WORKING') return task;
    await wait(120);
  }
  throw Error('timeout');
}
async function create(command, maxFixes = 0, options = {}) {
  const ws = path.join(root, command);
  await mkdir(ws);
  if (options.useRules) await writeFile(path.join(ws, 'AGENTS.md'), '规则测试');
  await writeFile(path.join(ws, 'a.mjs'), 'export const answer=0;');
  const created = await request(
    '',
    {
      workspacePath: ws,
      title: command,
      command,
      topology: 'fanout',
      team: { meeting: false, worker: 'dsh', files: ['a.mjs'], maxFixes, ...options }
    },
    201
  );
  return settle(created.task.id);
}
try {
  let task = await create('review', 1, { retroMode: 'auto', blindReview: true, useRules: true });
  assert.equal(task.stage, 'FAILED', task.lanes[0].summary);
  assert.ok(task.team.paused);
  assert.equal(task.team.phase, 'review', task.lanes[0].summary);
  await server.shutdown();
  server = await createRelayServer(config);
  const resume = {
    expectedUpdatedAt: task.updatedAt,
    model: 'test-reviewer',
    fishReasoningEffort: 'low'
  };
  const route = '/' + task.id;
  await request(route + '/resume-team', resume);
  await request(route + '/resume-team', resume, 409);
  task = await settle(task.id);
  assert.equal(task.stage, 'SELECT_LANE', task.lanes[0].summary);
  assert.equal(task.team.fishReasoningEffort, 'low');
  assert.deepEqual(seen, ['plan', 'build', 'review', 'review', 'build', 'review']);
  assert.equal(task.team.calls, 6);
  assert.equal(task.team.events.filter((e) => e.role === '审查').at(-1).model, 'test-reviewer');
  assert.equal(
    await readFile(path.join(task.workspacePath, 'a.mjs'), 'utf8'),
    'export const answer=0;'
  );
  const adopted = (await request(route + '/lanes/' + task.lanes[0].id + '/adopt', {})).task;
  await request(route + '/review', {
    decision: 'approve',
    expectedUpdatedAt: adopted.updatedAt,
    note: '保留中文提示',
    checklist: adopted.reviewChecklist.map((c) => ({ ...c, checked: true }))
  });
  await request(
    '',
    {
      title: '低预算',
      workspacePath: task.workspacePath,
      command: 'test',
      topology: 'fanout',
      team: { files: ['a.mjs'], worker: 'dsh', maxFixes: 1, cap: 4 }
    },
    400
  );
  const project = (body, status) => request(route + '/project', body, status);
  let retro;
  for (let i = 0; i < 100; i++) {
    retro = (await project({})).retro;
    if (!retro.running) break;
    await wait(50);
  }
  assert.equal(retro.candidate, '补充边界检查和回归测试');
  assert.equal(retro.entries.at(-1).model, 'test-reviewer');
  assert.equal(retroCalls.length, 3);
  assert.equal((await project({})).notes.length, 0);
  const laneId = task.lanes[0].id;
  assert.ok((await project({ action: 'inspect', laneId })).changes.some((c) => c.path === 'a.mjs'));
  await project({ action: 'inspect', laneId: 'unknown' }, 404);
  const past = await project({ action: 'archive', laneId, version: 0 });
  assert.equal(past.lanes[0].archived, true);
  await project({ action: 'restore', laneId, version: 1 });
  await project({ action: 'save', version: 2, text: 'password=foo' }, 400);
  const note = (await project({ action: 'save', text: '项目规范', version: 2 })).notes[0];
  await project({ action: 'save', version: 2, text: '过时' }, 409);
  await project({ action: 'save', version: 3, text: '保留无障碍标签', id: note.id });
  await server.shutdown();
  server = await createRelayServer(config);
  assert.equal((await project({})).notes[0].text, '保留无障碍标签');
  const repeat = await request(
    '',
    {
      workspacePath: task.workspacePath,
      title: '再次协作',
      command: '复用样例',
      topology: 'fanout',
      team: { files: ['a.mjs'], worker: 'dsh', meeting: false, reuse: true }
    },
    201
  );
  assert.deepEqual(repeat.task.team.lessons, ['保留无障碍标签', '保留中文提示']);
  assert.equal((await settle(repeat.task.id)).stage, 'SELECT_LANE');
  assert.equal((await project({ action: 'forget', version: 4, id: note.id })).notes.length, 0);
  console.log('PASS project persistence, archive, restore, inspect, secret and conflict checks');
  const accepted = await project({ action: 'accept', text: retro.candidate, version: 5 });
  assert.equal(accepted.notes[0].text, retro.candidate);
  await project({ action: 'accept', text: retro.candidate, version: 6 }, 409);
  assert.deepEqual((await project({})).retro.decision, 'accept');
  console.log(
    'PASS automatic participant retrospective, reviewer synthesis, persistence, human gate and duplicate rejection'
  );
  console.log('PASS opt-in approved project notes');
  assert.match(await readFile(path.join(task.workspacePath, 'a.mjs'), 'utf8'), /answer=2/);
  console.log('PASS plan → DSH → quota → restart → review only → feedback → revision → adoption');
  task = await create('语法样例');
  assert.equal(task.team.phase, 'blocked');
  assert.equal(task.team.calls, 2);
  assert.equal(task.team.paused, false);
  await request('/' + task.id + '/resume-team', { expectedUpdatedAt: task.updatedAt }, 409);
  task = await create('越界样例');
  assert.equal(task.stage, 'FAILED');
  assert.match(task.lanes[0].summary, /越过/);
  console.log('PASS zero rework budget, invalid syntax and out-of-scope response');
  const abort = new AbortController();
  const events = await fetch('http://127.0.0.1:' + tcpPort(server) + '/api/events',
    { signal: abort.signal });
  const received = [];
  const reading = (async () => {
    let buffer = '';
    for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
      const frames = (buffer + chunk).split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        if (!/^event: (chat_delta|team_step_delta)\n/.test(frame)) continue;
        received.push(JSON.parse(frame.split('\ndata: ')[1]));
      }
    }
  })().catch(e => { if (!abort.signal.aborted) throw e; });
  async function until(test) {
    for (let i = 0; i < 200 && !test(); i++) await wait(10);
    assert.ok(test(), '未收到预期 SSE 事件');
  }
  async function skillApi(body) {
    const r = await fetch('http://127.0.0.1:'+tcpPort(server)+'/api/skills',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
    });
    assert.equal(r.status,200);
    return r.json();
  }
  const [fixture] = await skillApi({op:'import',source:'# 规范测试\nSKILL_FIXTURE_46',scope:'global',models:['dsh']});
  await skillApi({op:'enable',id:fixture.id});
  task = await create('单人验证', 0, { solo: true, planner: 'ignored', reviewer: 'ignored' });
  assert.ok(task.team.events.some(e=>e.note.includes('规范测试')));
  assert.ok(!JSON.stringify(task).includes('SKILL_FIXTURE_46'));
  assert.equal(task.stage, 'SELECT_LANE', task.lanes[0].summary);
  assert.deepEqual(
    task.team.events.filter((x) => x.role === '调度').map((x) => x.model),
    ['dsh', 'dsh', 'dsh']
  );
  assert.equal(task.team.events.filter((x) => x.usage).length, 2);
  const chat = '/' + task.id + '/chat';
  await until(() => received.some(e => e.phase === 'delivery' && e.path === 'a.mjs'));
  assert.ok(received.some(e => e.phase === 'build' && e.model === 'dsh' && e.textDelta));
  assert.ok(received.every(e => e.taskId === task.id && e.laneId === task.lanes[0].id));
  const body = { model:'gpt-6.3-astra', message:'流式验证', clientStreamId:'check_1' };
  await request(chat, { ...body, clientStreamId: 'bad id' }, 400);
  let done = false;
  const pending = request(chat, body).then(r => { done = true; return r; });
  await until(() => received.some(e => e.streamId === 'check_1' && e.textDelta === '上'));
  assert.equal(done, false);
  gate.resolve();
  assert.equal((await pending).text, '上下');
  await until(() => received.some(e => e.streamId === 'check_1' && e.status === 'completed'));
  assert.equal(received.filter(e=>e.streamId==='check_1').map(e=>e.textDelta).join(''), '上下');
  abort.abort();
  await reading;
  console.log('PASS real HTTP SSE before final response, team actor, committed file card and chat isolation');
  const reply = await request(chat, {
    model: 'dsh',
    message: '请解释',
    context: true,
    history: [{ name: '你', text: '我的上文' }]
  });
  assert.equal(reply.usage.input, 42);
  assert.equal(reply.text, '讨论完成');
  assert.deepEqual(reply.skills,['规范测试']);
  const q = { model: 'gpt-6.3-astra', message: '单聊档位测试' };
  const probe = (cards=true)=>request(chat,{...q,message:'交互开关测试',cards});
  async function toggleCard(op) {
    const r=await fetch('http://127.0.0.1:'+tcpPort(server)+'/api/extensions',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:'openui',op,permission:op==='grant'||op==='revoke'?'chat.cards':undefined})
    });
    assert.equal(r.status,200);
    await r.json();
  }
  assert.equal((await probe()).text,'plain');
  await toggleCard('enable');
  assert.equal((await probe()).text,'plain');
  await toggleCard('grant');
  assert.equal((await probe(false)).text,'plain');
  const enabled = await probe();
  assert.equal(enabled.cards,true);
  assert.equal(enabled.text,'cards');
  await toggleCard('revoke');
  assert.equal((await probe()).text,'plain');
  await toggleCard('disable');
  console.log('PASS OpenUI prompt requires extension, permission and client opt-in');
  for (const reasoningEffort of ['low', 'medium', 'high', 'xhigh']) {
    const res = await request(chat, { ...q, reasoningEffort });
    assert.equal(res.text, reasoningEffort);
    assert.equal(res.skills,undefined);
    assert.equal(res.reasoningEffort, reasoningEffort);
  }
  assert.equal((await request(chat, q)).text, task.gptReasoningEffort);
  const fishChat = await request(chat, { ...q, model: 'dsh', reasoningEffort: 'max' });
  assert.equal(fishChat.text, 'max');
  assert.equal(fishChat.reasoningEffort, 'max');
  await skillApi({op:'remove',id:fixture.id});
  await request(chat, { ...q, reasoningEffort: 'bad' }, 400);
  await request(chat, { ...q, model: 'dsh', reasoningEffort: 'bad' }, 400);
  await request(chat, { ...q, model: 'kimi', reasoningEffort: 'high' }, 400);
  console.log(
    'PASS per-message effort forwarding, fallback, unsupported values and non-Codex rejection'
  );
  await request(chat, { model: 'dsh', message: ' ' }, 400);
  assert.equal((await settle(task.id)).updatedAt, task.updatedAt);
  task = await create('三人验证', 0, { planner: 'gpt-plan', reviewer: 'gpt-review' });
  assert.equal(task.stage, 'SELECT_LANE');
  assert.deepEqual(
    task.team.events.filter((x) => x.role === '调度').map((x) => x.model),
    ['gpt-plan', 'dsh', 'gpt-review']
  );
  console.log(
    'PASS solo DSH, independent roles, event attribution, quota, usage and contextual chat without task mutation'
  );

  task = await create('互评验证', 0, {
    meeting: true,
    planner: 'gpt-plan',
    reviewer: 'gpt-review'
  });
  assert.equal(task.team.phase, 'challenge');
  assert.ok(task.team.paused);
  await server.shutdown();
  server = await createRelayServer(config);
  await request('/' + task.id + '/resume-team', {
    expectedUpdatedAt: task.updatedAt,
    model: 'gpt-backup'
  });
  task = await settle(task.id);
  assert.equal(task.stage, 'SELECT_LANE', task.lanes[0].summary);
  assert.deepEqual(
    task.team.events.filter((e) => e.role === '调度').map((e) => e.model),
    ['gpt-plan', 'dsh', 'gpt-review', 'gpt-backup', 'gpt-plan', 'dsh', 'gpt-backup']
  );
  task = await create('双人验证', 0, { meeting: true });
  assert.equal(task.stage, 'SELECT_LANE', task.lanes[0].summary);
  assert.equal(task.team.calls, 5);
  task = await create('阻塞验证', 0, { meeting: true });
  assert.equal(task.team.phase, 'blocked');
  assert.equal(task.team.calls, 2);
  console.log(
    'PASS shared proposals, cross-review, restart with substitute, decision in build and review, two-model deduplication, blocking veto'
  );
  const group = ['gpt-lead', 'dsh', 'gpt-review', 'gpt-extra', 'gpt-fifth'];
  reviews = 1;
  task = await create('多人验证', 1, {
    meeting: true,
    members: group,
    planner: group[0],
    reviewer: group[2]
  });
  assert.equal(task.stage, 'SELECT_LANE', task.lanes[0].summary);
  assert.equal(task.team.calls, 10);
  assert.equal(task.team.budget.estimate, 11);
  assert.equal(task.team.fixes, 1);
  assert.deepEqual(
    task.team.events.filter((x) => x.role === '成员建议').map((x) => x.model),
    group.slice(3)
  );
  assert.deepEqual(
    [...new Set(task.team.events.filter((x) => x.role === '调度').map((x) => x.model))],
    group
  );
  await request(
    '',
    {
      title: '强制复核',
      workspacePath: task.workspacePath,
      command: '重构',
      topology: 'fanout',
      team: { solo: true, worker: 'dsh', files: ['a.mjs'] }
    },
    409
  );
  await request(
    '',
    {
      title: '越界成员',
      workspacePath: task.workspacePath,
      command: 'test',
      topology: 'fanout',
      team: { members: ['dsh'], planner: 'gpt-lead', worker: 'dsh', files: ['a.mjs'] }
    },
    409
  );
  console.log(
    'PASS 10 calls including rework and re-review, five members, exact participant set, two advisors and HTTP review guard'
  );
  task = await create('鱼档位测试', 0, { fishReasoningEffort: 'max' });
  assert.equal(task.stage, 'SELECT_LANE', task.lanes[0].summary);
  assert.equal(task.team.fishReasoningEffort, 'max');
  assert.deepEqual(fishEfforts, ['max']);
  console.log('PASS fish reasoning effort is validated, stored, resumable and forwarded to DSH');
} finally {
  await server.shutdown();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
