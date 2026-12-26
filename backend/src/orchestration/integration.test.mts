import { taskFixture, stepFixture, stateFixture } from './sparseFixture.mjs'

import { required } from '../required.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm, access, writeFile } from 'node:fs/promises'
import { compilePage, integrationMeter, assemblyPrompt } from './integration.mjs'
import { authorizeNative, runNativeStep } from './native.mjs'
import { fixture, tasks, waitFor } from './fixture.mjs'

const node = stepFixture({ id: 'stage3', duty: 'integrator', writeScope: ['main.js'], dependsOn: [] })
const inputs = {
  'demo.html':
    '<head><script defer src="model.js"></script><script defer src="main.js"></script></head><body><!--private--><svg><symbol id="arrow"></symbol></svg><button id="run">Run</button></body>',
}
const project = {
  suite: { cases: [{ kind: 'browser' }] },
  references: ['model.js'],
  source: {
    'model.js':
      '/*' +
      'x'.repeat(4000) +
      '*/ function getState(){return {running:true};}\n  const API = {getState}; window.API=API;',
  },
}

test('integration / compact local DOM and indirect exports, preserve repair state, fallback on unsafe inputs', () => {
  const s = { project, outputs: { stage3: { files: { 'main.js': 'run()' } } } }
  const page = compilePage(s, node, inputs)
  assert.deepEqual(required(page, 'page').order, ['model.js', 'main.js'])
  assert.equal(required(page, 'page').prior, 'run()')
  const prompt = assemblyPrompt(
    taskFixture({ command: 'Demo', orchestration: s }),
    node,
    required(page, 'assembly'),
    'repair'
  )
  assert.match(prompt, /running:true/)
  assert.match(prompt, /button/)
  assert.deepEqual(required(page, 'page').icons, ['arrow'])
  assert.doesNotMatch(prompt, /private/)
  assert.doesNotMatch(prompt, /xxx/)
  for (const value of ['async', 'type="module"', 'src2 async'])
    assert.equal(
      compilePage(s, node, { 'demo.html': inputs['demo.html'].replace('defer', value) }),
      undefined
    )
  for (const changes of [
    { live: true },
    { references: [] },
    { source: { ...project.source, 'main.js': 'existing' } },
  ])
    assert.equal(compilePage({ project: { ...project, ...changes } }, node, inputs), undefined)
})

test('integration / node budget includes cached input, counts each turn once and excludes unstarted calls', () => {
  const previous = { id: '1', nodeId: node.id, usage: { input: 60, cached: 50, output: 10 } }
  const s = stateFixture({
    policy: { budgets: { maxIntegrationTokens: 100 } },
    invocations: [
      previous,
      { ...previous, id: '2' },
      { ...previous, nodeId: 'other' },
      { nodeId: node.id, providerCallState: 'definitely_not_executed' },
    ],
  })
  const meter = (output: number) => integrationMeter(s, node, '2', { input: 9, output })
  assert.equal(required(meter(0), 'meter').status, 'normal')
  assert.equal(required(meter(1), 'meter').status, 'warning')
  assert.deepEqual(meter(21), { status: 'exhausted', limit: 100, used: 100 })
  assert.equal(required(integrationMeter(s, node, '2'), 'integrationMeter').status, 'unknown')
  assert.equal(integrationMeter(s, stepFixture({ duty: 'developer' })), undefined)
  Reflect.deleteProperty(s.policy.budgets, 'maxIntegrationTokens')
  assert.equal(required(meter(50000), 'meter').status, 'high')
})

test('integration / reject invalid per-node token budgets at task creation', async (t) => {
  const { request, input } = await fixture(t)
  for (const maxIntegrationTokens of [0, -1, 1.5, '12']) {
    const res = await request(tasks, { ...input, budgets: { maxIntegrationTokens } }, 400)
    assert.match(JSON.stringify(res), /INVALID_BUDGET/)
  }
})

test('integration / structured output goes only to the assigned checkpoint, invalid output fails closed', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'neko-assembly-'))
  const workspacePath = await mkdtemp(path.join(tmpdir(), 'neko-original-'))
  t.after(async () => {
    for (const root of [home, workspacePath]) await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const task = taskFixture({
    workspacePath,
    id: 'assembly',
    orchestration: { project: {} as { nativeBase?: object }, invocations: [], outputs: {} },
  })
  task.orchestration.project.nativeBase = required(
    await authorizeNative(home, task, { baseline: {} }, {}),
    'native base'
  )
  const events: { kind: string }[] = []
  const run = (summary: string, target = node) =>
    runNativeStep({
      home,
      task,
      node: target,
      request: { prompt: '', assembly: true, signal: new AbortController().signal },
      record(_s, e) {
        assert(e && typeof e === 'object' && 'kind' in e && typeof e.kind === 'string')
        events.push({ kind: e.kind })
      },
      call: { id: '1', agentId: 'codex', modelId: 'fixture' },
      agent: {
        agentId: 'codex',
        async runNative({ native }) {
          assert('onUsage' in native && typeof native.onUsage === 'function')
          native.onThread('demo')
          native.onUsage({ input: 100, output: 20 })
          return { status: 'succeeded', summary, usage: { input: 100, output: 20 } }
        },
      },
    })
  const good = await run(JSON.stringify({ code: 'render();', path: 'outside.js' }))
  assert.deepEqual(Object.keys(required(good.nativeFiles, 'assembled files')), ['main.js'])
  assert.equal(required(good.nativeFiles, 'good.nativeFiles')['main.js'], 'render();')
  assert.ok(events.some((e) => e.kind === 'tokens'))
  const file = 'src/new/package/leaf.ts'
  const nested = await run(JSON.stringify({ code: 'export const n=3;', path: '../other.ts' }), {
    ...node,
    writeScope: [file],
  })
  assert.equal(nested.status, 'succeeded')
  assert.deepEqual(Object.keys(required(nested.nativeFiles, 'nested files')), [file])
  assert.equal(required(nested.nativeFiles, 'nested.nativeFiles')[file], 'export const n=3;')
  await assert.rejects(access(path.join(workspacePath, 'src')), { code: 'ENOENT' })
  assert.equal((await run('bad')).reason, 'INVALID_FILE_BLOCKS')
  await assert.rejects(access(path.join(workspacePath, 'main.js')), { code: 'ENOENT' })
})

test('integration / scheduler stops before dispatching another integration after a measured overrun', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-limit-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  await writeFile(path.join(root, 'main.js'), 'export const value=0;')
  await writeFile(path.join(root, 'answer.js'), 'export const n=0;')
  await writeFile(
    path.join(root, 'main.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import {value} from './main.js';test('main.js',()=>assert.equal(value,42));"
  )
  let count = 0
  const agents = ['lead', 'dev'].map((agentId) => ({
    agentId,
    modelId: 'demo',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run() {
      return {
        status: 'succeeded',
        summary: JSON.stringify({
          strategy: 'team',
          deliverable: 'project',
          taskType: 'integration',
          difficulty: 'medium',
          why: '模块',
          acceptance: ['返回42'],
          steps: [
            { slot: 1, duty: 'developer', files: ['answer.js'], goal: '实现', after: [] },
            { slot: 2, duty: 'integrator', files: ['main.js'], goal: '集成', after: [1] },
          ],
        }),
      }
    },
    async runNative({
      native,
    }: {
      native: {
        onThread: (arg1: string) => void
        onUsage?: (arg1: { input: number; output: number; cached: number }) => void
        workspacePath: string
      }
    }) {
      native.onThread(agentId)
      if (agentId === 'lead') count++
      const usage = { input: 90, output: 15, cached: 50 }
      native.onUsage?.(usage)
      await writeFile(
        path.join(native.workspacePath, agentId === 'lead' ? 'main.js' : 'answer.js'),
        agentId === 'lead' ? 'export const value=1;' : 'export const n=42;'
      )
      return { status: 'succeeded', usage, summary: 'done' }
    },
  }))
  const { request, desktopProject, input } = await fixture(t, null, { localAgents: agents })
  const { task } = await request(
    tasks,
    {
      ...input,
      workspacePath: root,
      mode: 'smart',
      planning: { engineering: true, native: true, proposeFiles: true, test: 'main.test.mjs' },
      selection: { candidates: ['lead', 'dev'] },
      team: {
        mode: 'fixed',
        roles: { lead: 'integrator', dev: 'developer' },
        size: 2,
        parallelism: 1,
        alternates: [],
      },
      automation: { maxReworks: 1, autoDeliver: false },
      budgets: { maxCalls: 8, maxIntegrationTokens: 100 },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const plan = await waitFor(request, route, 'awaiting_approval')
  await desktopProject({
    action: 'approval',
    id: task.id,
    body: {
      expectedUpdatedAt: plan.updatedAt,
      idempotencyKey: 'approve',
      decision: 'approve',
      gate: 'plan',
      planVersion: 1,
      planHash: plan.orchestration.planHash,
    },
  })
  const { orchestration: s } = await waitFor(request, route, 'blocked', 20000)
  assert.equal(
    count,
    1,
    JSON.stringify({
      reason: s.blockedReason,
      turns: s.invocations.map((c: { nodeId: string; status: string; reason: string }) => [
        c.nodeId,
        c.status,
        c.reason,
      ]),
    })
  )
  assert.equal(s.blockedReason, 'BUDGET_EXCEEDED')
  assert.equal(s.integrationBudget.used, 105)
  assert.equal(s.invocations.at(-1).integrationBudget.status, 'exhausted')
})
