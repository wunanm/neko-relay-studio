import assert from 'node:assert/strict'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createMcpManager } from '../src/mcpManager.mts'
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { resumeWhenFree } from '../src/orchestration/drivers/codex/agent.mts'
import { bailianResources } from '../src/orchestration/ledger.mts'
// Real model calls, synthetic failures, never writes a member draft.
import { tcpPort } from '../src/tcpPort.mts'
import type { Invocation, PlanNode, Repair } from './verification-evidence.mts'
import { evidence as readEvidence } from './verification-evidence.mts'
import { verificationRoot } from './verification-temp.mts'

assert.equal(process.argv[2], '--live')
const dir = await mkdtemp(path.join(verificationRoot, 'recovery-'))
const site = path.join(dir, 'site'),
  dataFile = path.join(dir, 'tasks.json')
await mkdir(site)
console.log(dir)
const resources = await bailianResources(process.env)
assert(resources?.direct)
const mcp = createMcpManager(dataFile),
  step = randomInt(11, 40)
const evidence = { capped: 0, truncated: 0, lookups: 0, serviceFailures: 0, busy: 0 }
const original = resources.direct.invoke
resources.direct.invoke = async (req) => {
  const cap = req.tools && !evidence.capped
  if (cap) evidence.capped++
  const reply = await original(cap ? { ...req, maxOutputTokens: 2 } : req)
  if (reply.truncated) evidence.truncated++
  return reply
}
// The same real Codex adapter runs after one pre-submit busy signal.
// No remote request is cancelled or replayed by the harness.
const memberHub = {
  consume: () => false,
  bind({ list }: import('../src/orchestration/drivers/runtime.mts').MemberHooks) {
    const codex = list().find((a) => a.agentId === 'codex')
    assert(codex?.runNative)
    const run = codex.runNative.bind(codex)
    codex.runNative = async (req) => {
      if (!('threadId' in req.native) || !req.native.threadId || evidence.busy) return run(req)
      return resumeWhenFree(
        () => {
          if (!evidence.busy) {
            evidence.busy++
            throw Object.assign(Error('fixture'), { code: 'NATIVE_SESSION_BUSY' })
          }
          return run(req)
        },
        req.native,
        req.signal
      )
    }
  },
}
const api = createOrchestrationApi({
  dataFile,
  resources,
  mcp,
  memberHub,
  broadcast() {},
  env: { NEKO_CODEX_ENABLED: '1' },
})
const base = '/api/orchestration/tasks',
  test = 'report.test.mjs'
let route: string
async function request(url: string, body?: Record<string, unknown>) {
  const r = await api.handle(body ? 'POST' : 'GET', url, body)
  if (r.status >= 400) throw Error(`${r.status} ${r.body.code} ${r.body.error}`)
  return readEvidence(r.body)
}
const peer = createServer(async (req, res) => {
  if (req.url === '/health') {
    const phase = (await request(route)).task.orchestration.status
    const fault = phase === 'testing' && !evidence.serviceFailures
    if (fault) evidence.serviceFailures++
    res.writeHead(fault ? 503 : 200).end()
    return
  }
  if (req.method !== 'POST' || req.url !== '/mcp') return res.writeHead(404).end()
  let body = ''
  for await (const c of req) body += c
  const { id, method, params } = JSON.parse(body)
  const reply = (result: unknown) =>
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  if (!id) return res.writeHead(202).end()
  if (method === 'initialize')
    return reply({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'rounding', version: '1' },
    })
  if (method === 'tools/list')
    return reply({ tools: [{ name: 'batch_size', inputSchema: { type: 'object', required: ['region'] } }] })
  if (method === 'tools/call' && params.name === 'batch_size' && params.arguments.region === 'local') {
    evidence.lookups++
    return reply({ content: [{ type: 'text', text: JSON.stringify({ step }) }] })
  }
  return res.writeHead(400).end()
})
peer.listen(0, '127.0.0.1')
await once(peer, 'listening')
const url = `http://127.0.0.1:${tcpPort(peer)}`
const suite = `import test from 'node:test';
import assert from 'node:assert/strict';
import {units} from './units.mjs';
import {report} from './report.mjs';
test('units.mjs rejects invalid quantities',()=>{for(const n of [null,0,-1,1.2,'5'])assert.equal(units(n),0)});
test('report.mjs respects batch size',()=>{for(const n of [1,10,123,401])assert.equal(report(n),'件数 '+Math.ceil(n/${step})*${step})});
test('report.mjs external dependency readiness',async()=>assert.equal((await fetch('${url}/health')).status,200,'External health probe failed; leave tests intact and verify again'));
`
const initial = {
  'units.mjs': 'export function units(n){return 0}\n',
  'report.mjs': "export function report(n){return ''}\n",
  [test]: suite,
}
for (const [name, text] of Object.entries(initial))
  await writeFile(path.join(site, name), text, { flag: 'wx' })
const files = ['units.mjs', 'report.mjs']
const maxWallMs = 900000
try {
  const added = await mcp.manage({ op: 'add', url: `${url}/mcp`, name: '批量参数' })
  assert('servers' in added)
  const [{ id }] = added.servers
  const connected = await mcp.manage({ op: 'connect', id })
  assert('servers' in connected)
  const [srv] = connected.servers
  assert(srv.manifest)
  const choice = {
    id,
    tool: 'batch_size',
    args: { region: 'local' },
    connection: srv.connection,
    hash: srv.manifest.hash,
  }
  await mcp.manage({ ...choice, op: 'grant' })
  await api.start()
  await request('/api/orchestration/registry')
  const { task } = await request(base, {
    idempotencyKey: randomUUID(),
    mode: 'smart',
    title: '固定测试与会话恢复',
    workspacePath: site,
    command:
      '实现按装箱规格向上取整的报表。仅两步，slot 1 developer 仅写 units.mjs，先用 mcp_call 读取已授权的一次性批量参数 step，具名导出 units(n)，非正整数或非 number 返回 0，其他数量向上取整到 step 的倍数。用 write_file 后依次用 build 试构建和 run_test 检查，看到下游尚未完成属于正常情况，勿改下游。slot 2 integrator 依赖第一步且仅写 report.mjs，导入 units，具名导出 report(n)，返回“件数 N”，N 是 units(n) 结果。原有测试及本机健康探针由宿主提供，严禁修改测试、绕过断言或自行联网。若健康探针暂不可用，核对源码并保留正确的实现让宿主复测。',
    planning: { files, references: [], test, engineering: true, native: true, mcp: choice },
    team: {
      mode: 'fixed',
      size: 2,
      parallelism: 1,
      roles: { dsh: 'developer', codex: 'integrator' },
      alternates: [],
    },
    selection: { candidates: ['dsh', 'codex'], preferred: ['codex'] },
    automation: { maxReworks: 2, autoDeliver: false },
    budgets: {
      maxCalls: 24,
      maxWallMs,
      maxIntegrationTokens: 200000,
      maxCost: { currency: 'CNY', amount: 0.65 },
    },
    unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] },
  })
  route = `${base}/${task.id}`
  let last: string | undefined,
    approved = false,
    granted = false,
    merged = false
  for (let i = 0; i < 1000; i++) {
    await wait(950)
    const { task: t } = await request(route),
      s = t.orchestration
    const calls = s.invocations.map((c: Invocation) => ({
      agent: c.agentId,
      status: c.status,
      reason: c.reason,
      usage: c.usage,
      resumed: c.native?.resumed,
      tools: c.activity?.filter((e) => e.status !== 'running').map((e) => [e.kind, e.status]),
    }))
    const line = JSON.stringify([s.status, s.failureReason ?? s.blockedReason, calls.length, calls.at(-1)])
    if (last !== line) {
      last = line
      console.log(line)
    }
    const body = { expectedUpdatedAt: t.updatedAt, idempotencyKey: randomUUID() }
    if (s.status === 'awaiting_approval' && !granted) {
      await request(`${route}/grants`, {
        ...body,
        reason: 'D 盘恢复演练',
        kind: 'unknown_quota',
        providerId: 'bailian',
        connection: resources.accounts[0],
        resourceKeys: [resources.direct.modelId],
        limits: { maxCalls: 12, maxWallMs },
        expiresAt: new Date(Date.now() + maxWallMs).toISOString(),
      })
      granted = true
      continue
    }
    if (s.status === 'awaiting_approval' && !approved) {
      assert.equal(t.workspacePath, site)
      assert.equal(s.project.test, test)
      assert.deepEqual(
        s.plan.nodes.map((n: PlanNode) => n.writeScope),
        files.map((f) => [f])
      )
      assert.equal(s.planning.mcp.hash, choice.hash)
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: {
          ...body,
          gate: 'plan',
          decision: 'approve',
          planHash: s.planHash,
          planVersion: s.planVersion,
        },
      })
      approved = true
      continue
    }
    if (s.status === 'awaiting_merge_approval' && !merged) {
      assert(
        approved &&
          s.buildResult?.status === 'passed' &&
          s.testResult?.status === 'passed' &&
          s.testResult.tests === 3
      )
      for (const [f, text] of Object.entries(initial))
        assert.equal(await readFile(path.join(site, f), 'utf8'), text)
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: {
          ...body,
          gate: 'merge',
          decision: 'approve',
          planHash: s.planHash,
          planVersion: s.planVersion,
          subjectHash: s.subjectHash,
        },
      })
      merged = true
      continue
    }
    if (['completed', 'blocked', 'failed', 'cancelled', 'needs_revision', 'paused'].includes(s.status)) {
      const repairs = s.repairs?.map((r: Repair) => ({ round: r.round, reason: r.reason, owners: r.owners }))
      const pair = s.invocations.filter((c: Invocation) => c.agentId === 'codex' && c.kind === 'execution')
      const sameThread =
        !!pair[0]?.native?.threadId &&
        pair.length >= 2 &&
        pair.every((c) => c.native?.threadId && c.native.threadId === pair[0].native?.threadId)
      const totals = calls.reduce((sum, c) => sum + (c.usage?.input ?? 0) + (c.usage?.output ?? 0), 0)
      const summary = {
        status: s.status,
        calls,
        evidence,
        repairs,
        sameThread,
        totals,
        missing: calls.filter((c) => !c.usage).length,
      }
      await writeFile(path.join(dir, 'verification.json'), JSON.stringify(summary, null, 2))
      console.log({ evidence, repairs, sameThread, totals })
      assert.equal(s.status, 'completed')
      assert(merged)
      for (const f of files) assert.equal(await readFile(path.join(site, f), 'utf8'), s.documents[f])
      assert.equal(await readFile(path.join(site, test), 'utf8'), suite)
      assert(
        sameThread &&
          evidence.truncated === 1 &&
          evidence.lookups === 1 &&
          evidence.busy === 1 &&
          evidence.serviceFailures === 1
      )
      assert(calls.some((c) => c.reason === 'OUTPUT_LIMIT') && repairs.some((r) => r.reason === 'node_test'))
      const actions = calls
        .flatMap((c) => c.tools ?? [])
        .filter((a) => a[1] === 'completed')
        .map((a) => a[0])
      assert(actions.includes('build') && actions.includes('mcp'))
      break
    }
    if (i === 999) throw Error('Timeout')
  }
} finally {
  api.close()
  await mcp.close()
  peer.close()
  peer.closeAllConnections()
}
