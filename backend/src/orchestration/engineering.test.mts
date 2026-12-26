import { stepFixture, stateFixture } from './sparseFixture.mjs'
import { required } from '../required.mjs'
import type { JobRecord } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mjs'
import { buildModules } from './moduleBuild.mjs'
import { toolStep, toolPrompt } from './engineering.mjs'
import { parseFileBlocks } from '../handoffBuilder.mjs'
import { quote } from './ledger.mjs'

const ok = (value: unknown) => ({
  status: 'succeeded',
  summary: typeof value === 'string' ? value : JSON.stringify(value),
})
const step = (slot: number, duty: string, file: string, after: number[] = []) => ({
  slot,
  duty,
  files: file ? [file] : [],
  goal: `联调 ${file ?? duty}`,
  after,
})
const plan = (steps: { slot: number; duty: string; files: string[]; goal: string; after: number[] }[]) =>
  ok({
    strategy: 'team',
    deliverable: 'project',
    taskType: 'integration',
    difficulty: 'medium',
    why: '先并行再合并',
    acceptance: ['输出正确百分比'],
    steps,
  })
const actor = (agentId: string, run: unknown) => ({
  agentId,
  modelId: agentId,
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  run,
})
const action = (task: JobRecord, extra = {}) => ({
  expectedUpdatedAt: task.updatedAt,
  idempotencyKey: task.updatedAt,
  ...extra,
})
async function start(
  t: import('node:test').TestContext,
  people: { agentId: string }[],
  roles: object,
  planning: { test?: string; [setting: string]: unknown } = {},
  alternates: string[] = []
) {
  const { request, input, restart } = await fixture(t, null, { localAgents: people })
  if (planning.test)
    await writeFile(
      path.join(input.workspacePath, planning.test),
      "import test from 'node:test';import assert from 'node:assert/strict';import {value} from './index.mjs';test('index.mjs',()=>assert.equal(value,'50%'));"
    )
  const body = {
    ...input,
    mode: 'smart',
    planning: { engineering: true, proposeFiles: true, ...planning },
    ...(planning.test && { automation: { maxReworks: 2, autoDeliver: false } }),
    selection: { candidates: people.map((a) => a.agentId) },
    budgets: { maxCalls: 18 },
    team: {
      mode: 'fixed',
      size: Object.keys(roles).length,
      parallelism: Math.min(2, Object.keys(roles).length),
      roles,
      alternates,
    },
  }
  const { task } = await request(tasks, body, 201)
  const route = `${tasks}/${task.id}`
  const proposal = await waitFor(request, route, 'awaiting_approval')
  const { planVersion, planHash } = proposal.orchestration
  await request(
    `${route}/approval`,
    action(proposal, { gate: 'plan', decision: 'approve', planVersion, planHash })
  )
  return { route, request, input, restart, proposal }
}

test('两人三步，读取前置成果，联调失败只修复集成步骤，通过真实构建和 Node 测试后确认写入', async (t) => {
  let integrated = false
  const spec = plan([
    step(1, 'backend', 'api.mjs'),
    step(2, 'frontend', 'view.mjs'),
    step(2, 'frontend', 'index.mjs', [1]),
  ])
  const people = ['backend', 'frontend'].map((id) =>
    actor(
      id,
      async ({
        kind,
        nodeId,
        repairRound,
        prompt,
      }: {
        kind: string
        nodeId: string
        repairRound: unknown
        prompt: string
      }) => {
        if (kind === 'planner') return spec
        if (nodeId === 'work1')
          return ok({ tool: 'write', path: 'api.mjs', content: 'export const percent=50;', done: true })
        if (nodeId === 'work2')
          return ok({ tool: 'write', path: 'view.mjs', content: "export const label=n=>n+'%';", done: true })
        integrated = prompt.includes('export const percent=50') && prompt.includes('export const label')
        return ok({
          tool: 'write',
          path: 'index.mjs',
          done: true,
          content:
            'import {' +
            (repairRound ? 'percent' : 'missing as percent') +
            "} from './api.mjs';import {label} from './view.mjs';export const value=label(percent);",
        })
      }
    )
  )
  const { route, request, input, proposal } = await start(
    t,
    people,
    { backend: 'backend', frontend: 'frontend' },
    { test: 'run.test.mjs' }
  )
  assert.equal(proposal.orchestration.teamIds.length, 2)
  assert.deepEqual(proposal.orchestration.plan.nodes[2].dependsOn, ['work1', 'work2'])
  const ready = await waitFor(request, route, 'awaiting_merge_approval')
  const s = ready.orchestration
  assert.equal(integrated, true)
  assert.deepEqual(
    s.repairs.map((r: { reason: string; nodeIds: unknown }) => [r.reason, r.nodeIds]),
    [['build', ['work3']]]
  )
  assert.equal(s.invocations.length, 5)
  assert.equal(s.testResult.tests, 1)
  assert.equal(s.buildResult.outputs.length, 3)
  assert.ok(
    s.evidence.some(
      (e: { gateId: string; validity: string; status: string }) =>
        e.gateId === 'build' && e.validity === 'superseded' && e.status === 'failed'
    )
  )
  assert.equal((await request(`${route}/ledger`)).ledger.length, 5)
  const entry = path.join(input.workspacePath, 'index.mjs')
  await assert.rejects(readFile(entry), { code: 'ENOENT' })
  await request(
    `${route}/approval`,
    action(ready, { gate: 'merge', decision: 'approve', subjectHash: s.subjectHash })
  )
  assert.match(await readFile(entry, 'utf8'), /label\(percent\)/)
})

test('同一任务三人交付：截断后重试，返工引入构建回归时恢复检查点，复测后自动交付', async (t) => {
  const counts: Record<string, number> = { work1: 0, work2: 0, work3: 0 }
  let retryPrompt = ''
  const spec = plan([
    step(1, 'backend', 'api.mjs'),
    step(2, 'frontend', 'view.mjs'),
    step(3, 'developer', 'index.mjs', [1, 2]),
  ])
  const people = ['api', 'view', 'join'].map((id) =>
    actor(id, async ({ kind, nodeId, prompt }: { kind: string; nodeId: string; prompt: string }) => {
      if (kind === 'planner') return spec
      const turn = ++counts[nodeId]
      if (nodeId === 'work1')
        return ok({ tool: 'write', path: 'api.mjs', content: 'export const n=50;', done: true })
      if (nodeId === 'work2')
        return turn === 1
          ? { status: 'failed', reason: 'OUTPUT_LIMIT' }
          : ok("<<<FILE: view.mjs>>>\nexport const label=n=>n+'%';\n<<<END_FILE>>>")
      if (turn === 3) retryPrompt = prompt
      const content =
        turn === 1
          ? "export const value='original-49%';"
          : turn === 2
            ? "import {missing} from './api.mjs';export const value=missing;"
            : "import {n} from './api.mjs';import {label} from './view.mjs';export const value=label(n);"
      return ok({ tool: 'write', path: 'index.mjs', content, done: true })
    })
  )
  const { request, input, restart } = await fixture(t, null, { localAgents: people })
  await writeFile(
    path.join(input.workspacePath, 'run.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import {value} from './index.mjs';test('index.mjs',()=>assert.equal(value,'50%'));"
  )
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'smart',
      planning: { engineering: true, proposeFiles: true, test: 'run.test.mjs' },
      automation: { maxReworks: 2, autoDeliver: true },
      selection: { candidates: ['api', 'view', 'join'] },
      budgets: { maxCalls: 12 },
      team: {
        mode: 'fixed',
        size: 3,
        parallelism: 2,
        roles: { api: 'backend', view: 'frontend', join: 'developer' },
      },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const ready = await waitFor(request, route, 'awaiting_approval')
  await request(
    `${route}/approval`,
    action(ready, {
      gate: 'plan',
      decision: 'approve',
      planVersion: 1,
      planHash: ready.orchestration.planHash,
    })
  )
  // Three real build/test cycles can exceed the default 6 s while other suites are running.
  const { orchestration: s } = await waitFor(request, route, 'completed', 20_000)
  assert.deepEqual(
    s.revisionHistory.map((r: { kind: string }) => r.kind),
    ['retry', 'repair', 'rollback']
  )
  assert.deepEqual(counts, { work1: 1, work2: 2, work3: 3 })
  assert.match(retryPrompt, /original-49%/)
  assert.doesNotMatch(retryPrompt, /import \{missing\}/)
  assert.deepEqual(s.revisionHistory.at(-1).kept, ['work1', 'work2'])
  assert.equal(s.revisionHistory.at(-1).checkpointRound, 1)
  assert.equal(s.repairs.length, 2)
  assert.equal(s.testResult.status, 'passed')
  assert.match(await readFile(path.join(input.workspacePath, 'index.mjs'), 'utf8'), /label\(n\)/)
  await restart()
  assert.deepEqual(
    (await request(tasks)).tasks.map((t: { id: string }) => t.id),
    [task.id]
  )
  assert.equal((await request(route)).task.orchestration.revisionHistory.length, 3)
  assert.equal((await request(`${route}/ledger`)).ledger.length, 7)
})

test('工具草稿跨暂停、重启及候补接手保留，读、查、替换与试构建逐次计入预算', async (t) => {
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers()
  let turn = 0,
    seen = false
  const people = [
    actor('owner', async ({ kind }: { kind: string }) => {
      if (kind === 'planner') return plan([step(1, 'developer', 'progress.ts')])
      if (turn++) return { status: 'not_started', reason: 'QUOTA_EXHAUSTED' }
      started.resolve(undefined)
      await gate.promise
      return ok({ tool: 'write', path: 'progress.ts', content: 'export const percent:number=0;' })
    }),
    actor('backup', async ({ prompt }: { prompt: string }) => {
      seen ||= prompt.includes('percent:number=0')
      return ok(
        [
          { tool: 'search', query: 'percent' },
          { tool: 'read', path: 'progress.ts' },
          { tool: 'replace', path: 'progress.ts', before: '=0', after: '=50' },
          { tool: 'build' },
          { tool: 'finish' },
        ][turn++ - 2]
      )
    }),
  ]
  const { route, request, restart } = await start(t, people, { owner: 'developer' }, {}, ['backup'])
  await Promise.race([started.promise, new Promise((resolve) => setTimeout(resolve, 1200))])
  try {
    await request(`${route}/pause`, action((await request(route)).task))
  } finally {
    gate.resolve(undefined)
  }
  for (
    let i = 0;
    i < 100 && (await request(route)).task.orchestration.invocations.at(-1).status === 'running';
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 20))
  await restart()
  const paused = await waitFor(request, route, 'paused')
  assert.match(paused.orchestration.workspaces.work1.files['progress.ts'], /=0/)
  await request(`${route}/resume`, action(paused))
  const { orchestration: s } = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(seen, true)
  assert.match(s.documents['progress.ts'], /=50/)
  assert.equal(s.buildResult.status, 'passed')
  assert.equal(s.handoffs.work1.to, 'backup')
  assert.deepEqual(
    s.invocations.flatMap((c: { tool?: { name?: string } }) => c.tool?.name ?? []),
    ['write', 'search', 'read', 'replace', 'build', 'finish']
  )
  assert.equal(s.invocations.at(-2).tool.status, 'passed')
})

test('并行成员读取后无需等另一槽交付，单节点格式修复保留兄弟成果', async (t) => {
  const gate = Promise.withResolvers(),
    calls = { a: 0, b: 0 }
  const spec = plan([step(1, 'developer', 'a.js'), step(2, 'frontend', 'b.js')])
  let overlapped = false,
    slowDone = false
  const people = [
    actor('a', async ({ kind, prompt }: { kind: string; prompt: string }) => {
      if (kind === 'planner') return spec
      calls.a++
      if (calls.a === 1) return ok({ tool: 'search', query: 'const' })
      if (calls.a === 2) {
        overlapped = !slowDone
        gate.resolve(undefined)
        return ok('未按文件格式交付')
      }
      assert.match(prompt, /INVALID_FILE_BLOCKS/)
      return ok('<<<FILE: a.js>>>\nconst a=1;\n<<<END_FILE>>>')
    }),
    actor('b', async ({ kind }: { kind: string }) => {
      if (kind === 'planner') return spec
      calls.b++
      await Promise.race([gate.promise, new Promise((r) => setTimeout(r, 1500))])
      slowDone = true
      return ok('<<<FILE: b.js>>>\nconst b=2;\n<<<END_FILE>>>')
    }),
  ]
  const { route, request } = await start(t, people, { a: 'developer', b: 'frontend' })
  const { orchestration: s } = await waitFor(request, route, 'awaiting_merge_approval')
  assert.equal(overlapped, true)
  assert.deepEqual(calls, { a: 3, b: 1 })
  assert.deepEqual(Object.keys(s.documents).sort(), ['a.js', 'b.js'])
  assert.equal(
    s.invocations.filter((c: { retryReason: string }) => c.retryReason === 'INVALID_FILE_BLOCKS').length,
    1
  )
})

test('截断响应仅重试一次，输出配额受剩余费用和 token 共同约束', async (t) => {
  const price = (amount: number) => ({ maxCost: { amount, currency: 'CNY' } })
  assert.equal(required(quote('abc', price(1), 1, 12288), 'quote').outputLimit, 12288)
  assert.ok(required(quote('abc', price(0.02), 1, 12288), 'quote').reservedMicros <= 20000)
  assert.equal(required(quote('abc', { ...price(1), maxTokens: 300 }, 0, 12288), 'quote').outputLimit, 41)
  let calls = 0
  const a = actor('a', async ({ kind }: { kind: string }) => {
    if (kind === 'planner') return plan([step(1, 'developer', 'a.js')])
    calls++
    return { status: 'failed', reason: 'OUTPUT_LIMIT' }
  })
  const { request, route } = await start(t, [a], { a: 'developer' })
  const task = await waitFor(request, route, 'failed')
  assert.equal(calls, 2)
  assert.deepEqual(task.replan.rerun, ['work1'])
  const { task: next } = await request(`${route}/replan`, action(task))
  assert.equal(next.orchestration.status, 'awaiting_approval')
  assert.equal(next.orchestration.nodeStates.work1.retryReason, 'OUTPUT_LIMIT')
})

test('快照写入保留已有的结尾换行与空文件', async () => {
  const node = stepFixture({ id: 'a', writeScope: ['a.js'], dependsOn: [] })
  const state = stateFixture({
    project: { references: [], source: {} },
    nodeStates: { a: {} },
    workspaces: {} as Record<string, { forceFinish?: boolean }>,
  })
  for (const content of ['', 'x', 'x\n', 'x\n\n', 'x\r\n']) {
    const result = await toolStep(state, node, ok({ tool: 'write', path: 'a.js', content, done: true }))
    assert.equal(
      parseFileBlocks(required(result.summary, 'result.summary'))[0].content,
      content === 'x' ? 'x\n' : content.replace(/\r\n/g, '\n')
    )
  }
})

test('重读同一范围时保留行号并要求直接交付', async () => {
  const node = stepFixture({ id: 'a', writeScope: ['a.js'], dependsOn: [] })
  const s = stateFixture({
    project: { references: [], source: { 'a.js': 'a\nb\nc' } },
    nodeStates: { a: { status: 'running' } },
    policy: { budgets: { maxCalls: 8 } },
    invocations: [],
    workspaces: {} as Record<string, { forceFinish?: boolean }>,
  })
  for (let i = 0; i < 2; i++) {
    const step = await toolStep(s, node, ok({ tool: 'read', path: 'a.js' }))
    assert('draft' in step)
    Object.assign(s.workspaces, { a: step.draft })
  }
  assert.equal(s.workspaces.a.forceFinish, true)
  assert.match(toolPrompt(s, node), /"extraCalls":0/)
  assert.match(toolPrompt(s, node), /"end":3/)
})

test('并行草稿不可交叉读写，工具不执行任意命令，TSX 构建只解析快照', async () => {
  const node = stepFixture({ id: 'a', writeScope: ['a.ts'], dependsOn: [] })
  const state = stateFixture({
    project: { references: [], source: { 'b.ts': 'hidden' } },
    nodeStates: { a: {} },
    workspaces: { b: { files: { 'b.ts': 'secret' } } },
  })
  for (const request of [
    { tool: 'read', path: 'b.ts' },
    { tool: 'write', path: 'b.ts', content: 'x' },
    { tool: 'exec', command: 'unknown' },
  ]) {
    const result = await toolStep(state, node, ok(request))
    assert('status' in result)
    assert.equal(result.status, 'failed')
  }
  const result = await toolStep(state, node, ok({ tool: 'search', query: 'secret' }))
  const reply = result.draft
  assert(
    reply && 'reply' in reply && reply.reply && typeof reply.reply === 'object' && 'matches' in reply.reply
  )
  assert.deepEqual(reply.reply.matches, [])
  const files = {
    'view.tsx': "import React from 'react';import {value} from './a';export const progress=<b>{value}</b>;",
    'a.ts': 'export const value:number=42;',
  }
  const built = await buildModules(files, ['view.tsx'])
  assert.equal(built.status, 'passed')
  assert.deepEqual(built.external, ['react'])
  assert.equal(built.modules, 2)
  assert.equal((await buildModules({ 'app.ts': "import './not-approved';" }, ['app.ts'])).status, 'failed')
})
