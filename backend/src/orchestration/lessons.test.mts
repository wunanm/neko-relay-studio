import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fixture, tasks, waitFor } from './fixture.mts'

const endpoint = 'orchestration/experience'
const agent = (agentId: string, respond: (req: { kind: string; prompt: string }) => string) => ({
  agentId,
  modelId: agentId,
  health: { status: 'available' },
  capabilities: { tags: ['text'] },
  run: async (req: { kind: string; prompt: string }) => ({
    status: 'succeeded',
    summary: respond(req),
    usage: { input: 10, output: 5 },
  }),
})

test('项目约定按验收通过的选择习惯推荐，暂停、修改、减少选用和重置后失效', async (t) => {
  const { input, request, restart } = await fixture(
    t,
    null,
    {
      localAgents: [agent('author', () => '已核对'), agent('reviewer', () => 'PASS')],
      checks: { delivery: () => true },
    },
    { NEKO_SIMULATION: '1' }
  )
  const memory = (body = {}) =>
    request('orchestration/memory', { workspacePath: input.workspacePath, action: 'list', ...body })
  const {
    notes: [note],
  } = await memory({ action: 'save', version: 0, text: '沿用丁香紫' })
  const change = async (action: string) =>
    request(endpoint, { action, confirmed: true, expectedRevision: (await request(endpoint)).revision })
  let count = 0
  async function finish(selected = true, version = 1) {
    const { task } = await request(
      tasks,
      {
        ...input,
        command: '优化手机首页',
        idempotencyKey: `memo${++count}`,
        ...(selected && { memory: { ids: [note.id], version } }),
        collaboration: { author: 'author', reviewer: 'reviewer' },
        approvalPolicy: { plan: 'auto', merge: 'auto' },
      },
      201
    )
    const done = await waitFor(request, `${tasks}/${task.id}`, 'completed')
    assert.equal(!!done.orchestration.memory, selected)
  }
  await finish()
  assert.equal((await memory()).hints, undefined)
  await finish()
  await restart()
  const [hint] = (await memory()).hints
  assert.ok(hint.words.includes('窄屏'))
  assert.deepEqual([hint.selected, hint.total, hint.id], [2, 2, note.id])
  await change('disable')
  assert.equal((await memory()).hints, undefined)
  await finish(false)
  await change('enable')
  await change('rebuild')
  assert.deepEqual((await memory()).hints, [hint])
  await finish(false)
  await finish(false)
  assert.equal((await memory()).hints, undefined)
  await finish()
  assert.equal((await memory()).hints[0].selected, 3)
  await memory({ action: 'save', id: note.id, version: 1, text: '沿用雾蓝色' })
  assert.equal((await memory()).hints, undefined)
  for (let i = 0; i < 6; i++) await finish(true, 2)
  assert.equal((await memory()).hints[0].selected, 6)
  await change('reset')
  await change('rebuild')
  assert.equal((await memory()).hints, undefined)
})

test('工程验收按失败用例归因，跨文件复用，连续提醒无效后停止', async (t) => {
  let file: string,
    turn = 0
  const worker = agent('writer', ({ kind, prompt }: { kind: string; prompt: string }) => {
    if (kind === 'planner') {
      assert.doesNotMatch(prompt, /同项目易错项/)
      return JSON.stringify({
        deliverable: 'project',
        strategy: 'single',
        taskType: 'feature_development',
        difficulty: 'low',
        why: '测试单文件',
        acceptance: ['标题含完成数'],
        steps: [{ goal: '写出标题', files: [file] }],
        cases: [
          {
            criterion: 1,
            title: '完成数',
            kind: 'json',
            file,
            input: '["title"]',
            expected: '"已完成 3 项"',
          },
        ],
      })
    }
    if (turn++) assert.doesNotMatch(prompt, /同项目易错项/)
    return `<<<FILE: ${file}>>>\n{"title":"已完成 ${turn === 1 ? 0 : 3} 项"}\n<<<END_FILE>>>`
  })
  const { input, request } = await fixture(t, null, { localAgents: [worker] })
  for (let i = 0; i < 5; i++) {
    file = `private-title-${i}.json`
    turn = 0
    const { task } = await request(
      tasks,
      {
        ...input,
        mode: 'smart',
        selection: { candidates: ['writer'] },
        planning: { proposeFiles: true, generateTests: true },
        automation: { maxReworks: 1, autoDeliver: true },
        idempotencyKey: file,
      },
      201
    )
    const route = `${tasks}/${task.id}`
    const cur = await waitFor(request, route, 'awaiting_approval')
    await request(`${route}/approval`, {
      gate: 'plan',
      decision: 'approve',
      expectedUpdatedAt: cur.updatedAt,
      idempotencyKey: 'approved',
      planVersion: 1,
      planHash: cur.orchestration.planHash,
    })
    const { orchestration: s } = await waitFor(request, route, 'completed')
    const lessons = s.attempts
      .filter((a: { lesson: unknown }) => a.lesson)
      .map((a: { lesson: { code: string } }) => a.lesson.code)
    assert.deepEqual(lessons, i === 2 || i === 3 ? ['json'] : [])
    const [tip] = (await request(endpoint)).lessons
    assert.equal(tip.repaired, i + 1)
    assert.equal(tip.tasks, i + 1)
    assert.doesNotMatch(JSON.stringify(tip), /private-title/)
    if (i === 3) assert.equal(tip.status, 'resting')
  }
})

test('独立复审的重复退回改变下一份初稿，隔离项目、暂停、撤回、重算和重置', async (t) => {
  const drafts: string[] = [],
    reviews: string[] = []
  const author = agent('author', ({ prompt }: { prompt: string }) => {
    drafts.push(prompt)
    return /同项目易错项|上次错误/.test(prompt) ? '先开会再交稿' : '先交稿再开会'
  })
  const reviewer = agent('reviewer', ({ prompt }: { prompt: string }) => {
    reviews.push(prompt)
    return prompt.includes('先交稿再开会')
      ? 'REVISE: 上次错误，先后顺序反了。不要泄露旧任务 SECRET_OLD'
      : 'PASS'
  })
  const { input, request, restart } = await fixture(t, null, {
    localAgents: [author, reviewer],
    checks: { delivery: () => true },
  })
  const change = async (action: string, lessonId: string | undefined = undefined) =>
    request(endpoint, {
      action,
      lessonId,
      confirmed: true,
      expectedRevision: (await request(endpoint)).revision,
    })
  let count = 0
  async function run(workspacePath = input.workspacePath) {
    const spec = {
      ...input,
      workspacePath,
      command: '说明会议和交稿安排',
      idempotencyKey: `task${++count}`,
      collaboration: { author: 'author', reviewer: 'reviewer', maxReworks: 1 },
      approvalPolicy: { plan: 'auto', merge: 'auto' },
    }
    drafts.length = reviews.length = 0
    const { task } = await request(tasks, spec, 201)
    const { orchestration: s } = await waitFor(request, `${tasks}/${task.id}`, 'completed')
    assert.doesNotMatch(drafts[0], /SECRET_OLD/)
    assert.ok(reviews.every((p) => !p.includes('同项目易错项')))
    return s
  }
  assert.equal((await run()).invocations.length, 4)
  assert.equal((await request(endpoint)).lessons[0].status, 'watching')
  assert.equal((await run()).invocations.length, 4)
  const [tip] = (await request(endpoint)).lessons
  assert.equal(tip.code, 'timing')
  assert.equal(tip.status, 'active')
  assert.equal(tip.repaired, 2)
  assert.doesNotMatch(JSON.stringify(tip), /SECRET_OLD/)
  await restart()
  const other = path.join(input.workspacePath, 'other')
  await mkdir(other)
  assert.equal((await run(other)).invocations.length, 4)
  await change('disable')
  assert.equal((await run()).invocations.length, 4)
  await change('enable')
  await change('mute', tip.id)
  const restored = await change('rebuild')
  assert.equal(restored.lessons.find((l: { id: string }) => l.id === tip.id).status, 'muted')
  assert.equal((await run()).invocations.length, 4)
  await change('unmute', tip.id)
  await change('refine', tip.id)
  await restart()
  const next = await run()
  assert.equal(next.invocations.length, 2)
  assert.equal(next.attempts[0].lesson.id, tip.id)
  assert.match(drafts[0], /先后顺序/)
  assert.equal(next.attempts[0].lesson.text, tip.alternative)
  assert.ok(drafts[0].includes(tip.alternative))
  const reverted = await change('restoreLesson', tip.id)
  assert.equal(reverted.lessons.find((l: { id: string }) => l.id === tip.id).text, tip.text)
  await run()
  await run()
  const learned = (await change('rebuild')).lessons.find((l: { id: string }) => l.id === tip.id)
  assert.deepEqual([learned.tasks, learned.first, learned.used, learned.status], [6, 3, 3, 'resting'])
  await change('reset')
  await restart()
  assert.deepEqual((await change('rebuild')).lessons, [])
  assert.equal((await run()).invocations.length, 4)
})
