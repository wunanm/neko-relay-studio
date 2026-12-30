import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { historyScore } from './historyScore.mts'
import { parseNeko } from './orchestration/drivers/antigravity/cli.mts'
import { remainingPercent, snapshotLine, windowsFor } from './orchestration/drivers/codex/limits.mts'
import { completion } from './orchestration/drivers/shared/completion.mts'
import { assertReview, collectHistory } from './performance.mts'
import { required } from './required.mts'
import { assign } from './schedule.mts'
import { createRelayServer } from './server.mts'
import { tcpPort } from './tcpPort.mts'
import { checkProxy, failureReason, parseDsh, proxyPort, teamSettings } from './team.mts'

assert.throws(() => teamSettings({ files: ['.env'] }))
assert.equal(teamSettings({ files: ['a.mjs'], fishReasoningEffort: 'max' }).fishReasoningEffort, 'max')
assert.throws(() => teamSettings({ files: ['a.mjs'], fishReasoningEffort: 'ultra' }), /大肥鱼思考档位/)
{
  const realFetch = globalThis.fetch

  let body: { enable_thinking?: boolean; reasoning_effort?: string; enable_search?: boolean } | undefined
  try {
    globalThis.fetch = async (_url, init) => {
      body = JSON.parse(String(required(init, 'init').body))
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '直连答复' } }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    const direct = await completion(
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      'test-key',
      'deepseek-v4.1-flash-1214',
      { handoffPrompt: '思考测试', reasoningEffort: 'max', signal: new AbortController().signal },
      '百炼'
    )
    assert.equal(direct.rawResponse, '直连答复')
    assert.equal(required(body, 'body').enable_thinking, true)
    assert.equal(required(body, 'body').reasoning_effort, 'max')
    assert.equal(required(body, 'body').enable_search, undefined)
  } finally {
    globalThis.fetch = realFetch
  }
  console.log('PASS Bailian direct enables thinking with effort and leaves web search off')
}
const roster = ['gpt-6.3-astra', 'neko', 'neko:claude-sonnet', 'dsh', 'kimi', 'acp']
for (let mask = 1; mask < 64; mask++) {
  const members = roster.filter((_, i) => mask & (1 << i))
  const team = teamSettings({
    members,
    files: ['a.mjs'],
    meeting: true,
    worker: members[0],
    planner: members[0],
    reviewer: members.at(-1),
  })
  assert.deepEqual(team.members, members)
  assert.equal(assertReview({ team, command: 'test' }), 'easy')
}
console.log('PASS all 63 non-empty membership combinations, including default Neko and Kimi')
assert.throws(() => proxyPort(-1))
assert.match(failureReason(Error('429')), /额度/)
const proxy = net.createServer((s) => s.end())
await new Promise((r) => proxy.listen(0, '127.0.0.1', () => r(undefined)))
const port = tcpPort(proxy)
await checkProxy(port)
await new Promise((r) => proxy.close(r))
await assert.rejects(checkProxy(port))
console.log('PASS scope, proxy preflight, quota recognition')
assert.deepEqual(
  windowsFor({
    primary: { usedPercent: 14, windowDurationMins: 300, resetsAt: 123 },
    secondary: null,
  }),
  [{ used: 14, minutes: 300, reset: 123 }]
)
assert.deepEqual(windowsFor(null), [])
assert.deepEqual(
  parseDsh(
    [
      { phase: 'step_end', usage: { inputTokens: 120, outputTokens: 7 } },
      { phase: 'step_end', usage: { inputTokens: 42, outputTokens: 3 } },
      { type: 'final', text: '完成' },
    ]
      .map((x) => JSON.stringify(x))
      .join('\n')
  ),
  { rawResponse: '完成', usage: { input: 162, output: 10 } }
)
assert.throws(() => parseDsh('{"type":"error","message":"429"}'), /quota/)
const stamp = Date.now(),
  row = JSON.stringify({
    timestamp: new Date(stamp).toISOString(),
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: 27, window_minutes: 300, resets_at: stamp / 1000 + 60 },
        secondary: { used_percent: 89, window_minutes: 10080, resets_at: stamp / 1000 - 10 },
      },
    },
  })
assert.equal(required(snapshotLine(row, stamp), 'snapshotLine').windows.length, 1)
assert.equal(required(snapshotLine(row, stamp), 'snapshotLine').windows[0].used, 27)
assert.equal(snapshotLine(row, stamp + 70000), undefined)
assert.equal(snapshotLine(row.replace('codex', 'other'), stamp), undefined)
assert.equal(snapshotLine('bad data'), undefined)
const result = JSON.stringify({
  event: 'result',
  result: { status: 'SUCCESS', response: '来自猫猫', usage: { input_tokens: 12, output_tokens: 7 } },
})
assert.deepEqual(parseNeko(result), { rawResponse: '来自猫猫', usage: { input: 12, output: 7 } })
assert.throws(() => parseNeko(result.replace('SUCCESS', 'ERROR')))
console.log('PASS Antigravity stream results and usage, stale or mismatched quota snapshots excluded')
const valid = (used: number | string) => ({ used, reset: Date.now() / 1000 + 7200 })
assert.equal(remainingPercent([null, valid(22), valid(100)]), 0)
assert.equal(remainingPercent([valid(0)]), 100)
assert.equal(remainingPercent([valid(20), valid(30)]), 70)
assert.equal(
  remainingPercent([valid('10'), valid(-1), valid(101), valid(NaN), { used: 1, reset: 100 }], 100),
  null
)
assert.equal(remainingPercent(null), null)
const pool = ['gpt-6.3-astra', 'dsh', 'neko:gemini-4-neon-high']

const testUsage: {
  codex: { windows: object[] }
  neko: string
  money: { coupons?: number }
  installed: Record<string, boolean>
} = {
  codex: { windows: [valid(50)] },
  neko: 'Gemini Models\tWeekly Limit Remaining\t43%\t',
  money: { coupons: 200 },
  installed: { codex: true, dsh: true, neko: true },
}
const route = (command: string, usage = testUsage) => assign({ pool, command, files: ['a'] }, usage)
assert.throws(() => assign({ pool: ['kimi'], command: 'test', files: [] }, testUsage), /额度未知/)
assert.equal(
  assign({ pool, command: 'test', files: [] }, { ...testUsage, codex: { windows: [valid(60)] } }).planner,
  pool[2]
)
const easy = route('补测试')
assert.equal(easy.worker, 'dsh')
assert.equal(easy.planner, pool[0])
assert.equal(easy.reviewer, pool[2])
assert.notEqual(route('数据库迁移').worker, 'dsh')
assert.notEqual(route('补测试', { ...testUsage, money: { coupons: 0 } }).worker, 'dsh')
assert.notEqual(route('补测试', { ...testUsage, money: { coupons: 1 } }).worker, 'dsh')
assert.throws(
  () => route('test', { ...testUsage, codex: { windows: [valid(100)] }, money: {}, neko: '' }),
  /额度/
)
console.log(
  'PASS real team contribution remainingPercent, zero, expiry, mixed quotas, hard and easy assignment'
)
assert.equal(historyScore(), 0)
const good = { attempts: 20, successes: 18, reworks: 1, metered: 20, tokens: 16000 }
for (const key of [{ successes: 5 }, { reworks: 15 }, { tokens: 800000 }])
  assert.ok(historyScore(good) > historyScore({ ...good, ...key }))
assert.ok(Number.isFinite(historyScore({ attempts: NaN })))
assert.throws(
  () =>
    assertReview({
      command: '数据库迁移',
      team: { files: ['a'], reviewer: 'dsh', difficulty: 'easy' },
    }),
  /复杂/
)
assert.throws(
  () =>
    assertReview(
      {
        command: '重构',
        team: { files: ['a'], reviewer: 'neko', events: [{ role: '审查', model: 'dsh' }] },
      },
      undefined,
      true
    ),
  /复杂/
)
assert.throws(() => assign({ pool: ['dsh'], files: ['a'], command: '重构' }, testUsage), /复杂/)
const low = { ...testUsage, codex: { windows: [valid(95)] } }
assert.equal(assign({ pool, command: '架构', files: ['a'] }, low).reviewer, pool[2])
const history = Array.from({ length: 12 }, () => ({
  stage: 'APPROVED',
  command: 'test',
  team: {
    files: ['a'],
    events: [
      { role: '调度', model: pool[2], phase: 'plan' },
      { role: '收到答复', usage: { input: 500, output: 20 } },
    ],
  },
}))
assert.equal(collectHistory(history)[0].tokens, 6240)
assert.equal(assign({ pool, command: 'test', files: ['a'] }, testUsage, history).planner, pool[2])
console.log(
  'PASS mandatory human gate prerequisites, no DSH complex review, role history changes assignment and rework/token penalties'
)
const root = await mkdtemp(path.join(os.tmpdir(), 'relay-team-test-'))
const dataFile = path.join(root, 'tasks.json')
const original = JSON.stringify([
  {
    id: 'old',
    workspacePath: root,
    stage: 'IN_REVIEW',
    updatedAt: new Date().toISOString(),
    title: 'legacy team',
    timeline: [],
    reviewChecklist: [],
    artifacts: [],
    team: { phase: 'blocked', paused: true },
  },
])
await writeFile(dataFile, original)
const server = await createRelayServer({ port: 0, dataFile, projectRoot: root, env: {} })
try {
  const base = `http://127.0.0.1:${tcpPort(server)}/api/tasks`
  const [archive] = (await (await fetch(base)).json()).tasks
  assert.equal(archive.team.phase, 'blocked')
  assert.equal(archive.legacyArchive, true)
  for (const action of [
    'resume-team',
    'pause-team',
    'project',
    'review',
    'team',
    'lanes/1/adopt',
    'attachments',
    'chat',
  ]) {
    const response = await fetch(`${base}/old/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    assert.equal(response.status, 409, action)
    assert.equal((await response.json()).code, 'LEGACY_READ_ONLY')
  }
  assert.equal(await readFile(dataFile, 'utf8'), original)
  console.log('PASS archived team state is readable and cannot resume, adopt or dispatch')
} finally {
  await server.shutdown()
  await rm(root, { recursive: true, force: true, maxRetries: 4 })
}
