import type { Invocation, Repair, PlanNode } from './verification-evidence.mts'
import { evidence as readEvidence } from './verification-evidence.mts'
// Opt-in live acceptance. Only prepares the upstream copy and tests before task creation.
// The only writer after consent is the regular native team and delivery transaction.
import { verificationRoot } from './verification-temp.mts'
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { bailianResources } from '../src/orchestration/ledger.mts'
import { mkdtemp, readFile, writeFile, readdir, cp } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import path from 'node:path'
import assert from 'node:assert/strict'

assert.equal(process.argv[2], '--live')
const dir = await mkdtemp(path.join(verificationRoot, 'shared-'))
console.log(dir)
const root = path.resolve(import.meta.dirname, '../..'),
  site = path.join(dir, 'site')
const file = 'index.js',
  suite = 'duration.test.mjs'
const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
await cp(path.join(root, 'frontend/node_modules/ms'), site, { recursive: true })
assert.equal(JSON.parse(await readFile(path.join(site, 'package.json'), 'utf8')).version, '2.1.3')
const tests =
  "import test from 'node:test';import assert from 'node:assert/strict';import ms from './index.js';\n" +
  "test('index.js original',()=>{assert.equal(ms('2m'),120000);assert.equal(ms(60000),'1m')});\n" +
  "test('index.js seconds',()=>{assert.equal(ms.seconds('250ms'),0.25);assert.equal(ms.seconds('1.5m'),90);for(const x of [null,'bad',42,'',{}])assert.equal(ms.seconds(x),null)});\n" +
  "test('index.js positive',()=>{for(const x of ['0','bad','-2h',null,5])assert.equal(ms.positive(x),false);assert.equal(ms.positive('2h'),true)});\n" +
  "test('index.js total',()=>{assert.equal(ms.total(['3m','4s','-2s','bad',1]),182000);assert.equal(ms.total(null),0);assert.equal(ms.total([]),0)});\n"
await writeFile(path.join(site, suite), tests, { flag: 'wx' })
async function snapshot() {
  const result: Record<string, string> = {}
  for (const name of await readdir(site)) result[name] = hash(await readFile(path.join(site, name)))
  return result
}
const initial = await snapshot()
await writeFile(path.join(dir, 'baseline.json'), JSON.stringify(initial))
const command =
  '给现有 ms 2.1.3 增加三个 CommonJS 函数属性，保留原有 API 和内部解析器。三个 slot 的 files 必须分别为 ["index.js"]。slot 1 developer 和 slot 2 frontend 各自在独立副本上并行开发，不依赖对方，均只追加到文件末尾，不改现有代码。developer 只实现 ms.seconds(v)，对原 ms 能解析的非空字符串返回毫秒数除以 1000，其他输入一律 null。frontend 只实现 ms.positive(v)，只有能解析为严格正时长的字符串返回 true，其余返回 false。slot 3 integrator 依赖 1 和 2，在同一个 index.js 里裁决两个末尾追加的冲突，保留两项功能并实现 ms.total(values)，数组里所有能解析的字符串的毫秒数之和，含负数，忽略非法值，不改输入，非数组返回0。都用 module.exports 暴露，复用原始解析器。不要修改测试或其他文件。不安装依赖。仅宿主做最终验收。'
const cat = 'neko:gemini-4-neon-medium',
  ids = ['dsh', cat, 'codex']
const resources = await bailianResources(process.env)
assert(resources?.direct)
const api = createOrchestrationApi({
  dataFile: path.join(dir, 'tasks.json'),
  broadcast() {},
  resources,
  env: { NEKO_CODEX_ENABLED: '1', NEKO_AGY_ENABLED: '1' },
})
const base = '/api/orchestration/tasks',
  maxWallMs = 1200000
async function req(url: string, body?: Record<string, unknown>) {
  const r = await api.handle(body ? 'POST' : 'GET', url, body)
  if (r.status >= 400) throw Error(`${r.body.code} ${r.body.error}`)
  return readEvidence(r.body)
}
try {
  await api.start()
  await req('/api/orchestration/registry')
  const { task } = await req(base, {
    title: '同文件协作实测',
    command,
    workspacePath: site,
    mode: 'smart',
    idempotencyKey: randomUUID(),
    planning: { engineering: true, native: true, files: [file], references: [], test: suite },
    team: {
      mode: 'fixed',
      size: 3,
      parallelism: 2,
      roles: { dsh: 'developer', [cat]: 'frontend', codex: 'integrator' },
      alternates: [],
    },
    selection: { candidates: ids, preferred: ['codex'] },
    automation: { maxReworks: 2, autoDeliver: false },
    budgets: {
      maxWallMs,
      maxCalls: 28,
      maxIntegrationTokens: 150000,
      maxCost: { currency: 'CNY', amount: 0.5 },
    },
    unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] },
  })
  const route = `${base}/${task.id}`
  let last: string | undefined,
    approved = false,
    merged = false
  for (let i = 0; i < 1260; i++) {
    await wait(1000)
    const { task: t } = await req(route),
      s = t.orchestration
    const calls = s.invocations.map((c: Invocation) => ({
      agent: c.agentId,
      kind: c.kind,
      status: c.status,
      reason: c.reason,
      usage: c.usage,
      native: c.native?.id,
      resumed: c.native?.resumed,
      validation: c.validationError,
    }))
    const line = JSON.stringify([
      s.status,
      s.blockedReason,
      s.failureReason,
      calls.length,
      calls.at(-1)?.status,
      s.integration?.[0]?.status,
    ])
    const summary = {
      taskId: t.id,
      status: s.status,
      reason: s.blockedReason ?? s.failureReason,
      calls,
      checks: s.planning.checks,
      approved,
      merged,
      tests: s.testResult?.tests,
      build: s.buildResult?.status,
      integration: s.integration,
      repairs: s.repairs?.map((x: Repair) => ({ reason: x.reason, owners: x.owners })),
    }
    if (last !== line) {
      console.log(line)
      last = line
      await writeFile(path.join(dir, 'report.json'), JSON.stringify(summary, null, 2))
    }
    const body = { expectedUpdatedAt: t.updatedAt, idempotencyKey: randomUUID() }
    if (s.status === 'awaiting_approval' && !approved) {
      assert.equal(t.workspacePath, site)
      assert.equal(s.project.test, suite)
      assert.deepEqual(
        s.plan.nodes.map((n: PlanNode) => n.writeScope),
        ids.map(() => [file])
      )
      assert.deepEqual(
        s.plan.nodes.map((n: PlanNode) => s.assignments[n.id]),
        ids
      )
      assert.deepEqual(s.project.shared, [{ file, writers: ['work1', 'work2'], resolver: 'work3' }])
      if (!s.grants.length) {
        await req(`${route}/grants`, {
          ...body,
          reason: '本机隔离副本',
          kind: 'unknown_quota',
          providerId: 'bailian',
          connection: resources.accounts[0],
          resourceKeys: [resources.direct.modelId],
          limits: { maxCalls: 12, maxWallMs },
          expiresAt: new Date(Date.now() + maxWallMs).toISOString(),
        })
        continue
      }
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: {
          ...body,
          gate: 'plan',
          decision: 'approve',
          planVersion: s.planVersion,
          planHash: s.planHash,
        },
      })
      approved = true
    }
    if (s.status === 'awaiting_merge_approval' && !merged) {
      assert(
        approved &&
          s.testResult?.tests === 4 &&
          s.testResult.status === 'passed' &&
          s.buildResult?.status === 'passed'
      )
      assert.equal(s.integration[0].status, 'integrated')
      assert.deepEqual(await snapshot(), initial)
      assert.equal(
        new Set(
          calls
            .filter(
              (c: { kind: string; status: string; native?: string }) =>
                c.kind === 'execution' && c.status === 'succeeded' && c.native
            )
            .map((c) => c.agent)
        ).size,
        3
      )
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: { ...body, gate: 'merge', decision: 'approve', subjectHash: s.subjectHash },
      })
      merged = true
    }
    if (s.status === 'completed') {
      assert(merged)
      const final = await snapshot()
      assert.deepEqual(final, { ...initial, [file]: hash(s.documents[file]) })
      const check =
        "const a=require('node:assert/strict'),m=require('./index.js'); for(let i=0;i<30;i++){const x=Math.floor(Math.random()*100000)+1; const xs=Object.freeze([x+'s','-1m','0.5s',null]); a.equal(m.seconds(x+'s'),x);a.equal(m.positive('-'+x+'s'),false);a.equal(m.total(xs),x*1000-59500);a.equal(m(x+'m'),x*60000)}"
      execFileSync(process.execPath, ['--permission', `--allow-fs-read=${site}`, '-e', check], {
        cwd: site,
        windowsHide: true,
        timeout: 20000,
        env: { SystemRoot: process.env.SystemRoot },
      })
      const versions = s.plan.nodes.map((n: PlanNode) => hash(s.outputs[n.id].files[file]))
      assert.equal(new Set(versions).size, 3)
      assert(calls.every((c) => c.usage))
      const verified = { ...summary, versions, independent: 30, final }
      await writeFile(path.join(dir, 'verified.json'), JSON.stringify(verified, null, 2))
      console.log('PASS live team', s.integration[0].conflicts, 'conflicts', calls.length, 'calls')
      break
    }
    if (
      ['blocked', 'failed', 'cancelled', 'needs_revision', 'paused', 'awaiting_test'].includes(s.status) ||
      i === 1259
    )
      throw Error(line)
  }
} finally {
  api.close()
}
