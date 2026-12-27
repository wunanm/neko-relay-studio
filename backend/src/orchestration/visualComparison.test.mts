import { required } from '../required.mts'
import type { JobRecord } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mts'
import { bailianResources, quote } from './ledger.mts'
import { textAgents } from './textAgents.mts'
import { bailianModel } from '../team.mts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
test('百炼直连 1214 携带原图，绑定模型授权并为图片留出预算', async (t) => {
  const resources = required(await bailianResources({ BAILIAN_API_KEY: 'local-test-only' }), 'resources')
  const [fish] = textAgents({}, resources.accounts, resources.direct)
  assert.equal(fish.modelId, 'deepseek-v4.1-flash-1214')
  assert.equal(fish.modelId, bailianModel)
  assert.ok(fish.capabilities.inputTypes.includes('image'))
  const { input } = await fixture(t)
  const file = path.join(input.workspacePath, 'test.png')
  await writeFile(file, Buffer.from(png, 'base64'))
  const sent: { url: string; model: string; messages: { content: { image_url: { url: string } }[] }[] }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: { body: string }) => {
    sent.push({ url, ...JSON.parse(options.body) })
    return Response.json({
      choices: [{ message: { content: '收到' } }],
      usage: { prompt_tokens: 49, completion_tokens: 3 },
    })
  })
  const budgets = { maxCost: { currency: 'CNY', amount: 0.1 } }
  const price = quote('目标图', budgets, 1)
  assert.ok(required(price, 'price').inputLimit > required(quote('目标图', budgets), 'quote').inputLimit)
  const result = await fish.run({
    bindAccount: () => true,
    images: [file],
    prompt: '目标图',
    signal: new AbortController().signal,
    quote: price,
  })
  assert.equal(result.status, 'succeeded')
  assert.equal(sent.length, 1)
  const [request] = sent
  assert.equal(request.model, fish.modelId)
  assert.equal(request.url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
  assert.equal(request.messages[0].content[1].image_url.url, `data:image/png;base64,${png}`)
  assert.equal(result.usage?.input, 49)
})

const draft = {
  deliverable: 'project',
  strategy: 'team',
  taskType: 'feature_development',
  difficulty: 'low',
  why: '验收主视觉',
  acceptance: ['显示进度'],
  steps: [{ duty: 'frontend', after: [], goal: '实现页面', files: ['index.html'] }],
  cases: [
    {
      criterion: 1,
      title: '首屏',
      kind: 'browser',
      file: 'index.html',
      input: '[]',
      expected: '[["visible","h1"]]',
    },
  ],
}
const page = (color: string) =>
  '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="background:' +
  color +
  '"><h1>进度</h1></body></html>'
const ok = (summary: string) => ({ status: 'succeeded', summary, usage: { input: 100, output: 50 } })
async function cycle(t: import('node:test').TestContext, malformed: boolean) {
  const seen: unknown[][] = []
  let attempt = 0
  const actor = {
    agentId: 'visual',
    modelId: 'visual',
    health: { status: 'available' },
    capabilities: { tags: ['text'], inputTypes: ['image', 'text'] },
    async run({ kind, prompt, images }: { kind: string; prompt: string; images: string[] }) {
      seen.push([kind, images.length])
      if (kind === 'planner') return ok(JSON.stringify(draft))
      if (kind === 'visual_review') {
        if (malformed) return ok('PASS')
        const bytes = await Promise.all(images.map((p) => readFile(p)))
        assert.equal(bytes[0].toString('base64'), png)
        assert.ok(bytes[1].toString().includes('1280') && bytes[2].toString().includes('390'))
        const wrong = bytes[1].toString().includes('pink')
        return ok(
          JSON.stringify({
            target: '白色背景',
            desktop: wrong ? '粉色' : '白色',
            mobile: wrong ? '粉色' : '白色',
            issues: wrong
              ? [{ viewport: '桌面', file: 'index.html', difference: '背景粉色', fix: '背景改为白色' }]
              : [],
          })
        )
      }
      if (++attempt === 2) assert.match(prompt, /背景改为白色/)
      return ok(`<<<FILE: index.html>>>\n${page(attempt === 1 ? 'pink' : 'white')}\n<<<END_FILE>>>`)
    },
  }
  const browser = async ({
    viewport,
    inputs,
  }: {
    viewport: { width: number }
    inputs: Record<string, string>
  }) => ({
    issues: [],
    jpeg: Buffer.from(viewport.width + inputs['index.html']),
  })
  const { input, request, restart } = await fixture(t, null, { localAgents: [actor], browser })
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'smart',
      command: '实现附图页面',
      selection: { candidates: ['visual'] },
      team: { mode: 'fixed', size: 1, parallelism: 1 },
      planning: { visual: true, generateTests: true, proposeFiles: true },
      budgets: { maxCalls: 6 },
      context: { images: [png] },
      automation: { maxReworks: 1, autoDeliver: true },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const ready = await waitFor(request, route, 'awaiting_approval')
  assert.equal((await request(`${route}/screenshots/target`)).image, `data:image/png;base64,${png}`)
  assert.deepEqual(seen, [['planner', 1]])
  await request(`${route}/approval`, {
    expectedUpdatedAt: ready.updatedAt,
    idempotencyKey: 'approve',
    gate: 'plan',
    decision: 'approve',
    planVersion: 1,
    planHash: ready.orchestration.planHash,
  })
  const result = await waitFor(request, route, malformed ? 'needs_revision' : 'completed')
  const s = result.orchestration
  if (malformed) {
    assert.equal(s.failureReason, 'VISUAL_INCOMPLETE')
    await assert.rejects(readFile(path.join(input.workspacePath, 'index.html')), { code: 'ENOENT' })
    return
  }
  assert.deepEqual(seen, [
    ['planner', 1],
    ['execution', 1],
    ['visual_review', 3],
    ['execution', 1],
    ['visual_review', 3],
  ])
  assert.equal(s.repairs[0].reason, 'visual')
  assert.deepEqual(
    s.evidence
      .filter((r: { visual: unknown }) => r.visual)
      .map((r: { visual: { status: string }; validity: unknown }) => [r.visual.status, r.validity]),
    [
      ['failed', 'superseded'],
      ['passed', 'valid'],
    ]
  )
  assert.match(await readFile(path.join(input.workspacePath, 'index.html'), 'utf8'), /white/)
  await restart()
  assert.equal((await request(`${route}/ledger`)).ledger.length, 5)
}

for (const scenario of ['complete', 'missing', 'budget'])
  test(`多文件网页验收及预算续作 ${scenario}`, async (t) => {
    let attempts = 0
    const spec = structuredClone(draft)
    spec.steps[0].files.push('style.css')
    spec.cases.push({ ...spec.cases[0], title: '点击', input: '[["click","h1"]]' })
    const actor = {
      agentId: 'visual',
      modelId: 'visual',
      health: { status: 'available' },
      capabilities: { tags: ['text'], inputTypes: ['image', 'text'] },
      async run({ kind }: { kind: string }) {
        if (kind === 'planner') return ok(JSON.stringify(spec))
        if (kind === 'visual_review')
          return ok(JSON.stringify({ target: '白色', desktop: '白色', mobile: '白色', issues: [] }))
        attempts++
        return ok(
          '<<<FILE: index.html>>>\n' +
            page('white') +
            '\n<<<END_FILE>>>\n<<<FILE: style.css>>>\nh1{color:black}\n<<<END_FILE>>>'
        )
      },
    }
    const browser = async ({ viewport }: { viewport: { width: number } }) => ({
      issues: attempts === 1 && scenario === 'budget' ? ['文字对比度 1'] : [],
      jpeg: Buffer.from(String(viewport.width)),
      resources:
        scenario === 'missing' && viewport.width === 390 ? ['index.html'] : ['index.html', 'style.css'],
    })
    const { input, request } = await fixture(t, null, { localAgents: [actor], browser })
    const { task } = await request(
      tasks,
      {
        ...input,
        mode: 'smart',
        command: '实现附图页面',
        selection: { candidates: ['visual'] },
        team: { mode: 'fixed', size: 1, parallelism: 1 },
        planning: { visual: true, generateTests: true, proposeFiles: true },
        budgets: { maxCalls: scenario === 'budget' ? 3 : 6 },
        context: { images: [png] },
        automation: { maxReworks: 1, autoDeliver: true },
      },
      201
    )
    const route = `${tasks}/${task.id}`
    const approve = (task: JobRecord) =>
      request(`${route}/approval`, {
        expectedUpdatedAt: task.updatedAt,
        idempotencyKey: `approve-${task.updatedAt}`,
        gate: 'plan',
        decision: 'approve',
        planVersion: task.orchestration.planVersion,
        planHash: task.orchestration.planHash,
      })
    await approve(await waitFor(request, route, 'awaiting_approval'))
    if (scenario === 'budget') {
      const revised = await waitFor(request, route, 'awaiting_approval')
      assert.equal(revised.id, task.id)
      const proposal = revised.orchestration.replans.at(-1)
      assert.equal(proposal.reason, 'BUDGET_EXCEEDED')
      assert.equal(proposal.automatic, true)
      assert.ok(proposal.renewal.maxCalls >= 4)
      assert.equal(revised.orchestration.planVersion, 2)
      assert.equal(attempts, 1)
      await approve(revised)
    }
    const done = await waitFor(
      request,
      route,
      scenario === 'missing' ? 'awaiting_merge_approval' : 'completed'
    )
    assert.deepEqual(
      done.orchestration.testResult.coveragePending,
      scenario === 'missing' ? ['style.css'] : []
    )
    assert.equal(attempts, scenario === 'budget' ? 2 : 1)
  })

test('计划阶段连续两次用例无效，在同一任务修订，保留首次审批与生成的测试', async (t) => {
  const bad = structuredClone(draft)
  bad.cases[0].file = 'outside.html'
  const actor = {
    agentId: 'writer',
    modelId: 'writer',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run() {
      return ok(JSON.stringify(++turn < 3 ? bad : draft))
    },
  }
  let turn = 0
  const { input, request } = await fixture(t, null, { localAgents: [actor], browser: async () => {} })
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'smart',
      planning: { generateTests: true, proposeFiles: true },
      team: { mode: 'fixed', size: 1, parallelism: 1 },
      selection: { candidates: ['writer'] },
      automation: { maxReworks: 2, autoDeliver: true },
    },
    201
  )
  const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_approval')
  assert.equal(s.project.suite.cases.length, 1)
  assert.deepEqual(
    s.revisionHistory.map((r: { reason: string }) => r.reason),
    ['INVALID_TEST_CASE', 'INVALID_TEST_CASE']
  )
  assert.equal(turn, 3)
  assert.equal((await request(tasks)).tasks.length, 1)
})

test('首版计划未生成时原地再规划，沿用调用记录且仍须审批', async (t) => {
  let calls = 0
  const agent = {
    agentId: 'planner',
    modelId: 'planner',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run() {
      calls++
      return ok(
        JSON.stringify(
          calls > 3 ? draft : { ...draft, cases: [{ ...draft.cases[0], file: 'not-allowed.html' }] }
        )
      )
    },
  }
  const { input, request, restart } = await fixture(t, null, {
    localAgents: [agent],
    browser: async () => {},
  })
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'smart',
      planning: { generateTests: true, proposeFiles: true },
      team: { mode: 'fixed', size: 1, parallelism: 1 },
      selection: { candidates: ['planner'] },
      automation: { maxReworks: 2, autoDeliver: true },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const blocked = await waitFor(request, route, 'blocked')
  assert.equal(blocked.replan.rebuildPlan, true)
  assert.equal(calls, 3)
  await restart()
  await request(`${route}/replan`, { expectedUpdatedAt: blocked.updatedAt, idempotencyKey: 'same-task' })
  const ready = await waitFor(request, route, 'awaiting_approval')
  assert.equal(ready.id, task.id)
  assert.equal(ready.orchestration.invocations.length, 4)
  assert.equal(ready.orchestration.planVersion, 1)
  assert.equal((await request(tasks)).tasks.length, 1)
})

test('目标、桌面、手机三图对照，视觉差异退回责任人并重拍复核', (t) => cycle(t, false))
test('只返回 PASS 缺少视觉证据，停止自动写入', (t) => cycle(t, true))
test('visual / combine layout, reserve a measured repair and retry partial evidence once', async (t) => {
  let writes = 0,
    reviews = 0
  const actor = {
    agentId: 'visual',
    modelId: 'visual',
    health: { status: 'available' },
    capabilities: { tags: ['text'], inputTypes: ['image', 'text'] },
    async run({ kind, prompt, images }: { kind: string; prompt: string; images: string }) {
      if (kind === 'planner') return ok(JSON.stringify(draft))
      if (kind === 'visual_review') {
        reviews++
        assert.equal(images.length, 4)
        const observations = ['Bird', 'Tree'].map((title, i) => ({
          title,
          viewport: '桌面',
          seen: `shape ${i}`,
          verdict: reviews === 3 && i === 0 ? 'unverified' : 'match',
        }))
        return ok(
          JSON.stringify({
            target: 'white',
            desktop: 'page',
            mobile: 'column',
            observations,
            issues:
              reviews <= 2
                ? [{ viewport: '桌面', file: 'index.html', difference: 'spacing', fix: 'increase padding' }]
                : [],
          })
        )
      }
      if (++writes === 2) {
        assert.match(prompt, /increase padding/)
        assert.match(prompt, /文字对比度/)
      }
      return ok(`<<<FILE: index.html>>>\n${page(['', 'pink', 'gray', 'white'][writes])}\n<<<END_FILE>>>`)
    },
  }
  const browser = async ({ viewport }: { viewport: { width: number } }) => ({
    issues: writes === 1 ? ['文字对比度 1'] : [],
    layoutOnly: writes === 1,
    jpeg: Buffer.from(`${viewport.width}-${writes}`),
    inventory: { titles: ['Bird', 'Tree'] },
    detail: Buffer.from('detail'),
  })
  const { input, request } = await fixture(t, null, { localAgents: [actor], browser })
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'smart',
      command: '实现附图页面',
      selection: { candidates: ['visual'] },
      team: { mode: 'fixed', size: 1, parallelism: 1 },
      planning: { visual: true, generateTests: true, proposeFiles: true },
      budgets: { maxCalls: 8 },
      context: { images: [png] },
      automation: { maxReworks: 1, visualReserve: 1, autoDeliver: true },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const ready = await waitFor(request, route, 'awaiting_approval')
  await request(`${route}/approval`, {
    expectedUpdatedAt: ready.updatedAt,
    idempotencyKey: 'approve',
    gate: 'plan',
    decision: 'approve',
    planVersion: 1,
    planHash: ready.orchestration.planHash,
  })
  const s = (await waitFor(request, route, 'completed')).orchestration
  assert.equal(writes, 3)
  assert.equal(reviews, 4)
  assert.equal(s.repairs[0].visualReserve, true)
  assert.ok(!s.repairs[1].visualReserve)
  assert.equal(s.testResult.visual.recheck.observations[0].verdict, 'unverified')
  assert.equal(s.invocations.length, 8)
})
