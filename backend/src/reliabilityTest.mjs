import {tcpPort} from './tcpPort.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir, unlink, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from 'node:http';
import { createRelayServer } from './server.mjs';
import { commitBatch, fingerprint } from './orcaEngine.mjs';
import { createHash } from 'node:crypto';

const root = await mkdtemp(path.join(os.tmpdir(), 'relay-regression-'));
const block = (file, code) => '<<<FILE: ' + file + '>>>\n' + code + '\n<<<END_FILE>>>';
let status = 503;
const rpc = createServer((req, res) => {
  req.resume();
  res.writeHead(status);
  res.end('{}');
});
await new Promise((r) => rpc.listen(0, '127.0.0.1', ()=>r(undefined)));
const config = {
  port: 0,
  dataFile: path.join(root, 'data/tasks.json'),
  projectRoot: root,
  env: {
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:' + tcpPort(rpc),
    ANTIGRAVITY_CSRF_TOKEN: 'test'
  },
  async executeModel({ workspacePath, model, handoffPrompt }) {
    assert.ok(handoffPrompt.includes(workspacePath));
    if (model === 'test-fail') {
      await wait(450);
      throw Error('offline');
    }
    if (model === 'test-delete') await unlink(path.join(workspacePath, 'del.txt'));
    return {
      rawResponse: block('main.mjs', model === 'test-invalid' ? 'const a=;' : 'export const a=2;')
    };
  }
};
let server = await createRelayServer(config);
const base = () => 'http://127.0.0.1:' + tcpPort(server);
async function api(route = '', body, expected = 200, method = 'POST') {
  const res = await fetch(base() + '/api/tasks' + route, {
    method: body ? method : 'GET',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' }
  });
  const data = await res.json();
  assert.equal(res.status, expected, route + ' ' + (data.message || res.status));
  return data;
}
async function get(id) {
  return (await api()).tasks.find((t) => t.id === id);
}
const ok = { model: 'test-good' },
  fail = { model: 'test-fail' },
  neko = { agentType: 'neko', model: 'carbon' };
async function make(title, lanes = [], topology = 'fanout', expected = 201) {
  const workspacePath = path.join(root, title);
  await mkdir(workspacePath);
  for (const f of ['keep.txt', 'del.txt', 'main.mjs'])
    await writeFile(path.join(workspacePath, f), 'old');
  return (
    await api(
      '',
      {
        title,
        command: 'test',
        workspacePath,
        topology,
        handoffMode: 'gate',
        gptTarget: 'codex',
        fanoutModels: lanes
      },
      expected
    )
  ).task;
}
async function settle(t) {
  for (let i = 0; i < 150; i++) {
    const current = await get(t.id);
    if (current.stage !== 'GPT_WORKING') return current;
    await wait(100);
  }
  throw Error('未收敛 ' + t.title);
}
const adopt = (t, status = 200, i = 0) =>
  api('/' + t.id + '/lanes/' + t.lanes[i].id + '/adopt', {}, status);
const approve = (t, expected = 200, checked = true) =>
  api(
    '/' + t.id + '/review',
    {
      decision: 'approve',
      expectedUpdatedAt: t.updatedAt,
      checklist: t.reviewChecklist.map((c) => ({ ...c, checked }))
    },
    expected
  );
try {
  const count = (await api()).tasks.length;
  await make('invalid', Array(7).fill(ok), 'fanout', 400);
  assert.equal((await api()).tasks.length, count);
  let t = await make('manual', [], 'relay');
  const apply = (rawResponse) =>
    api('/' + t.id + '/gpt-apply', { rawResponse, runSmokeCheck: false });
  const target = path.join(t.workspacePath, 'main.mjs');
  const b = await apply(block('keep.txt', 'new') + '\n' + block('main.mjs', 'export const a=;'));
  assert.equal(b.smokeCheckPassed, false);
  assert.equal(await readFile(target, 'utf8'), 'old');
  assert.equal(await readFile(path.join(t.workspacePath, 'keep.txt'), 'utf8'), 'old');
  await approve(b.task, 409);
  const good = (await apply(block('main.mjs', 'export const a=2;'))).task;
  await approve(good, 409, false);
  await approve({ ...good, updatedAt: 'stale' }, 409);
  await writeFile(target, 'other');
  await approve(good, 409);
  console.log(
    'PASS invalid input, syntax staging, stale review, unchecked items and fingerprint drift'
  );
  const tx = [];
  const hash = createHash('sha256').update('edit').digest('hex');
  await commitBatch(
    t.workspacePath,
    [{ path: 'main.mjs', old: await fingerprint(target), hash, content: 'edit' }],
    tx
  );
  await tx[0].rollback();
  assert.equal(await readFile(target, 'utf8'), 'other');
  t = await settle(await make('mixed', [{ model: 'test-delete' }, fail]));
  assert.equal(t.stage, 'SELECT_LANE');
  assert.deepEqual(
    t.lanes.map((x) => x.status),
    ['DONE', 'FAILED']
  );
  await approve(t, 409);
  await adopt(t, 409, 1);
  const main = path.join(t.workspacePath, 'main.mjs'),
    keep = path.join(t.workspacePath, 'keep.txt'),
    del = path.join(t.workspacePath, 'del.txt');
  await writeFile(keep, 'later');
  await writeFile(main, 'conflict');
  await adopt(t, 409);
  assert.equal(await readFile(main, 'utf8'), 'conflict');
  assert.equal(await readFile(del, 'utf8'), 'old');
  await writeFile(main, 'old');
  t = (await adopt(t)).task;
  await adopt(t, 409);
  assert.equal(await readFile(keep, 'utf8'), 'later');
  await assert.rejects(stat(del), { code: 'ENOENT' });
  assert.match(await readFile(main, 'utf8'), /a=2/);
  assert.equal((await approve(t)).task.stage, 'APPROVED');
  await adopt(t, 409, 1);
  await api('/' + t.id + '/fanout', { lanes: [ok] }, 409);
  await api('/' + t.id, { gptModel: 'test' }, 409, 'PATCH');
  assert.equal((await get(t.id)).stage, 'APPROVED');
  console.log(
    'PASS rollback, mixed completion, conflict, independent edits, deletion, winner and archive locks'
  );
  t = await settle(await make('failed', [fail, { model: 'test-invalid' }, neko]));
  assert.equal(t.stage, 'FAILED', JSON.stringify(t.lanes.map((l) => l.summary)));
  const health = await (await fetch(base() + '/api/health')).json();
  assert.equal(health.bridges.neko.connected, false);
  assert.equal(health.bridges.neko.configured, true);
  status = 200;
  t = await make('hybrid', [ok, fail], 'hybrid');
  await api('/' + t.id + '/neko-complete', { nekoSummary: 'done', autoLaunchGpt: true });
  await api('/' + t.id + '/handoff-to-gpt', {
    target: 'codex',
    launchClient: true,
    copyToClipboard: false
  });
  t = await settle(t);
  assert.equal(t.lanes.length, 2);
  assert.equal(t.stage, 'SELECT_LANE');
  console.log('PASS failed RPC, all failed, hybrid gate, two isolated lanes');
  t = await make('neko', [neko]);
  const lane = t.lanes[0],
    route = '/' + t.id + '/lanes/' + lane.id + '/complete';
  await wait(400);
  assert.ok(
    (await readFile(path.join(lane.workspacePath, '.relay/NEKO_BRIEF.md'), 'utf8')).includes(
      base() + '/api/tasks' + route
    )
  );
  await writeFile(path.join(lane.workspacePath, 'keep.txt'), 'neko');
  assert.equal((await api(route, { nekoSummary: 'done' })).task.stage, 'SELECT_LANE');
  await api(route, {}, 409);
  const abandoned = await make('abandon', [neko]);
  await wait(400);
  const cancelRoute = '/' + abandoned.id;
  const cancelled = await api(cancelRoute + '/cancel', { expectedUpdatedAt: abandoned.updatedAt });
  assert.equal(cancelled.task.stage, 'FAILED');
  await api(cancelRoute + '/lanes/' + abandoned.lanes[0].id + '/complete', {}, 409);
  await api(cancelRoute + '/fanout', { lanes: [ok] });
  assert.equal((await settle(abandoned)).stage, 'SELECT_LANE');
  console.log('PASS cancellation, late callback and retry');
  const single = await make('single', [], 'relay');
  await api('/' + single.id + '/neko-complete', { nekoSummary: 'ok' });
  await api('/' + single.id + '/handoff-to-gpt', { target: 'codex', launchClient: true });
  const delivered = await settle(single);
  assert.equal(delivered.stage, 'IN_REVIEW');
  assert.equal((await approve(delivered)).task.stage, 'APPROVED');
  console.log('PASS direct Codex adapter and atomic review');
  const interrupted = await make('restart', [neko]);
  await wait(400);
  await server.shutdown();
  server = await createRelayServer(config);
  assert.equal((await get(interrupted.id)).stage, 'FAILED');
  assert.equal((await get(t.id)).stage, 'SELECT_LANE');
  console.log('PASS dynamic callback URL, duplicate rejection and interrupted job recovery');
} finally {
  await server.shutdown();
  rpc.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
