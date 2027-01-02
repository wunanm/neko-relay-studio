import { required } from '../required.mts'
import { tcpPort } from '../tcpPort.mts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createRelayServer } from '../server.mts'
import { tasks, waitFor } from './fixture.mts'
import { inspectPackage } from '../ecosystem.mts'
import { taskOverview } from '../extensions.mts'
import { taskStatus } from '../../../packages/protocol/index.mts'

const publisher = generateKeyPairSync('ed25519')
function pack(version: string, pair = publisher) {
  const payload = JSON.stringify({
    schema: 1,
    id: 'dev.check',
    name: '复核',
    publisher: '示例',
    version,
    source: 'https://example.org/check',
    description: '复核演示',
    permissions: ['tasks.count', 'tasks.draft'],
    draft: '检查项目',
    checklist: ['确认范围'],
  })
  return JSON.stringify({
    payload,
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    signature: sign(null, Buffer.from(payload), pair.privateKey).toString('base64'),
  })
}
async function fixture(t: import('node:test').TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neko-ecosystem-'))
  let permit = false
  const start = () =>
    createRelayServer({
      dataFile: path.join(root, 'tasks.json'),
      port: 0,
      env: {},
      seedDemo: false,
      orchestration: {
        pickAcp: async () => process.execPath,
        memberHub: {
          file: path.join(root, 'members'),
          bind() {},
          consume() {
            return permit
          },
        },
      },
    })
  let server = await start()
  t.after(async () => {
    await server.shutdown()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  async function request(route: string, body?: object, expected = 200) {
    const r = await fetch(
      `http://127.0.0.1:${tcpPort(server)}/api/${route}`,
      body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    )
    const value = await r.json()
    assert.equal(r.status, expected, JSON.stringify(value).slice(0, 300))
    return value
  }
  let item: { id: string; revision: string }
  async function send(op: string, extra = {}) {
    const result = await required(
      server.desktopExtensions,
      'server.desktopExtensions'
    )({ id: item?.id, revision: item?.revision, op, ...extra })
    item = result.items[0]
    return result
  }
  async function install(raw: string) {
    const { preview } = await send('preview', { raw })
    return send('install', { confirm: true, token: required(preview, 'preview').token })
  }
  return {
    root,
    send,
    install,
    request,
    permit() {
      permit = true
    },
    async restart() {
      await server.shutdown()
      server = await start()
    },
  }
}

test('签名插件逐项授权，阻止篡改及发布者偷换，重启、升级和回退清理权限', async (t) => {
  const { send, install, restart } = await fixture(t)
  assert.throws(() => inspectPackage(pack('1.0.0').replace('复核演示', '假内容')), /签名/)
  await install(pack('1.0.0'))
  await assert.rejects(send('run'), /启用/)
  await send('enable')
  assert.equal(required((await send('run')).result, 'value').stats, undefined)
  await assert.rejects(send('grant', { permission: 'shell' }), /权限/)
  await send('grant', { permission: 'tasks.count' })
  const stats = required(required((await send('run')).result, 'value').stats, 'value')
  assert(typeof stats === 'object' && 'total' in stats)
  assert.equal(stats.total, 0)
  await restart()
  assert.equal(required((await send('run')).result, 'value').draft, undefined)
  await assert.rejects(install(pack('2.0.0', generateKeyPairSync('ed25519'))), /发布者/)
  const updated = (await install(pack('1.1.0'))).items[0]
  assert.equal(updated.enabled, false)
  assert.deepEqual(updated.grants, [])
  await send('enable')
  await send('grant', { permission: 'tasks.draft' })
  assert.equal(required((await send('run')).result, 'value').draft, '检查项目')
  const back = (await send('rollback')).items[0]
  assert.equal(back.version, '1.0.0')
  assert.deepEqual(back.grants, [])
})

test('任务概览覆盖全部任务状态，归档单独汇总且每个任务只计一次', () => {
  const groups = {
    running: ['planning', 'queued', 'running', 'reconnecting', 'testing', 'verifying', 'cancelling'],
    waiting: [
      'draft',
      'blocked',
      'paused',
      'awaiting_approval',
      'awaiting_test',
      'awaiting_selection',
      'awaiting_merge_approval',
      'needs_revision',
    ],
    failed: ['failed'],
    other: ['completed', 'cancelled', 'rejected'],
  }
  assert.deepEqual(Object.values(groups).flat().sort(), [...taskStatus.options].sort())
  for (const [group, statuses] of Object.entries(groups)) {
    for (const status of statuses) {
      const expected = { total: 1, running: 0, waiting: 0, failed: 0 }
      if (group !== 'other') Object.assign(expected, { [group]: 1 })
      assert.deepEqual(taskOverview({}, [{ status }]), expected, status)
    }
  }
  assert.deepEqual(
    taskOverview(
      { NEKO_WORKING: 1, GPT_WORKING: 2, IN_REVIEW: 1, APPROVED: 1, FAILED: 1 },
      taskStatus.options.map((status) => ({ status }))
    ),
    { total: 25, running: 10, waiting: 9, failed: 2 }
  )
})

test('内置任务概览和签名插件均将已暂停任务计入待处理', async (t) => {
  const { root, request, install, send, permit } = await fixture(t)
  permit()
  const { task } = await request(
    tasks,
    {
      workspacePath: root,
      title: '统计',
      command: '检查项目',
      mode: 'custom',
      idempotencyKey: 'new',
    },
    201
  )
  const paused = await request(`${tasks}/${task.id}/pause`, {
    expectedUpdatedAt: task.updatedAt,
    idempotencyKey: 'pause',
  })
  assert.equal(paused.task.orchestration.status, 'paused')
  const overview = (body: object) => request('extensions', { id: 'task-overview', ...body })
  await overview({ op: 'enable' })
  await overview({ op: 'grant', permission: 'tasks.count' })
  await install(pack('1.0.0'))
  await send('enable')
  await send('grant', { permission: 'tasks.count' })
  const counts = await overview({ op: 'run', action: 'summary' })
  assert.deepEqual(counts, { total: 1, waiting: 1, running: 0, failed: 0 })
  assert.deepEqual((await send('run')).result?.stats, counts)
})

test('ACP 真实子进程握手、按任务授权和技能范围，升级后旧授权不能再执行', async (t) => {
  const { root, request, send, permit } = await fixture(t)
  const script = path.join(root, 'agent.cjs')
  await writeFile(
    script,
    [
      "const reply=msg=>console.log(JSON.stringify({jsonrpc:'2.0',...msg}));",
      "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
      'const {method,id,params}=JSON.parse(line);',
      "if(method==='initialize')reply({id,result:{protocolVersion:1,agentInfo:{name:'Demo'}}});",
      "if(method==='session/new')reply({id,result:{sessionId:'one'}});",
      "if(method==='session/prompt'){",
      "const text=params.prompt[0].text.includes('开启复核')?'技能生效':'普通回答';",
      "reply({method:'session/update',params:{sessionId:'one',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});",
      "reply({id,result:{stopReason:'end_turn',usage:{inputTokens:12,outputTokens:5}}});}});",
    ].join('\n')
  )
  const { preview } = await send('program', { name: 'Demo', version: '1.0.0', args: [script] })
  await send('install', { confirm: true, token: required(preview, 'preview').token })
  await send('enable')
  await assert.rejects(send('probe'), /授权/)
  await send('grant', { permission: 'agent.launch' })
  assert.match(required((await send('probe')).message, 'value'), /Demo/)
  const { agentId } = (await send('grant', { permission: 'agent.prompt' })).items[0]
  const input = {
    title: '接入',
    command: '检查项目',
    mode: 'single',
    workspacePath: root,
    singleAgent: agentId,
    idempotencyKey: 'test',
  }
  await request(tasks, input, 403)
  permit()
  const { task } = await request(tasks, input, 201)
  const source = '# 复核\n开启复核'
  const skill = (
    await request('skills', {
      op: 'import',
      models: ['acp'],
      source,
      taskId: task.id,
      scope: 'project',
      core: true,
    })
  )[0]
  const change = (op: string, params = {}) => request('skills', { op, id: skill.id, ...params })
  await change('enable')
  const route = `${tasks}/${task.id}`
  await request(`${route}/approval`, {
    expectedUpdatedAt: task.updatedAt,
    gate: 'plan',
    decision: 'approve',
    planHash: task.orchestration.planHash,
    planVersion: 1,
    idempotencyKey: 'allow',
  })
  const result = await waitFor(request, route, 'awaiting_merge_approval')
  assert.match(result.orchestration.documents['result.md'], /技能生效/)
  assert.deepEqual(result.orchestration.invocations[0].skills, ['复核'])
  await request(
    'skills',
    { op: 'update', source: `${source}二`, id: skill.id, current: skill.sha256, expected: 'invalid' },
    400
  )
  const updated = (await change('update', { source: `${source}二`, current: skill.sha256 }))[0]
  assert.equal(updated.enabled, false)
  assert.equal(updated.version, 2)
  assert.equal((await change('rollback', { current: updated.sha256 }))[0].source, source)
  const next = (await send('program', { name: 'Demo', version: '2.0.0', args: [script] })).preview
  await send('install', { confirm: true, token: required(next, 'next').token })
  const list = await request('orchestration/registry/cached')
  assert.ok(!list.agents.some((a: { agentId: string }) => a.agentId === agentId))
  assert.equal((await send('rollback')).items[0].enabled, false)
})
