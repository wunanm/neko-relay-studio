import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type TestContext, test } from 'node:test'
import {
  executionExcerpt,
  executionRequest,
  explicitTarget,
  shareableHistory,
  validAttachmentName,
} from '../../../packages/protocol/index.mts'
import type { AgentRun } from '../contracts.mjs'
import { fixture, tasks, waitFor } from './fixture.mts'

const index = 'orchestration/channels'
const file = 'shipping.mjs'
const before = 'export const fee = 4\n'
const after = 'export const fee = 8\n'
const holdMarker = '<<<HOLD_FOR_CONFIRMATION>>>'
async function setup(
  t: TestContext,
  kind = 'direct',
  native = true,
  reply: 'deliver' | 'hold' | 'unknown' | 'unchanged' = 'deliver'
) {
  const seen: string[] = []
  const stop = {
    status: reply === 'unknown' ? 'unknown' : 'succeeded',
    summary: holdMarker,
    usage: { input: 15, output: 5 },
  }
  const member = {
    agentId: 'codex',
    modelId: 'demo',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run(req: AgentRun) {
      if (req.kind === 'consultation') return { status: 'succeeded', summary: '约定按箱计费' }
      seen.push(req.prompt)
      if (reply === 'hold' || reply === 'unknown') return stop
      const contents = reply === 'unchanged' ? before : after
      return { status: 'succeeded', summary: `<<<FILE: shipping.mjs>>>\n${contents}<<<END_FILE>>>` }
    },
    ...(native && {
      async runNative({
        prompt,
        native,
      }: {
        prompt: string
        native: { workspacePath: string; onThread: (thread: string) => void }
      }) {
        seen.push(prompt)
        assert.notEqual(native.workspacePath, workspacePath)
        native.onThread('isolated')
        if (reply === 'hold' || reply === 'unknown') return stop
        await writeFile(path.join(native.workspacePath, file), after)
        return { status: 'succeeded', summary: '已更新运费' }
      },
    }),
  }
  const { desktopProject, request, input, restart } = await fixture(t, null, { localAgents: [member] })
  const workspacePath = path.join(input.workspacePath, 'shipping')
  await mkdir(workspacePath)
  await writeFile(path.join(workspacePath, file), before)
  const { people } = await request(index)
  const [{ id, defaultKey: key }] = people
  const members = [{ id, key }]
  const create = async (kind: string) =>
    (await request(index, { kind, members, title: '运费', action: 'create' })).channel
  const channel = await create(kind)
  const room = `${index}/${channel.id}`
  const bind = async () =>
    (await request(`${room}/preferences`, { action: 'project', path: workspacePath })).channel.preferences
      .project.id
  const binding = await bind()
  assert.equal(
    (await request(`${room}/files`, { binding, taskDirectory: true })).workspacePath,
    workspacePath
  )
  const history = (
    await request(`${room}/room`, {
      key: randomUUID(),
      revision: 1,
      target: id,
      optionKey: key,
      message: '上次提及 other.mjs，不要修改',
    })
  ).messages.map((m: { id: string }) => m.id)
  const body = executionRequest({
    idempotencyKey: randomUUID(),
    workspacePath,
    channelId: channel.id,
    channelRevision: channel.revision,
    command: '修改 shipping.mjs 将运费调整为 8',
    candidates: ['codex'],
    native,
    images: [],
    conversation: {
      binding,
      history,
      attachments: [{ name: 'note.txt', text: '运费例子，不得修改 private.ts' }],
    },
  })
  const launch = (request: object = body) => desktopProject({ action: 'launch', body: { ...request } })
  return { seen, request, launch, desktopProject, workspacePath, body, history, room, bind, create, restart }
}

for (const native of [true, false])
  test(`conversation execution starts ${native ? 'native direct' : 'group patch'} L0 once and stops at review`, async (t) => {
    const { seen, request, launch, workspacePath, room, restart } = await setup(
      t,
      native ? 'direct' : 'group',
      native
    )
    const { task } = await launch()
    const route = `${tasks}/${task.id}`
    const pending = await waitFor(request, route, 'awaiting_merge_approval', 18000)
    const card = await request(`${route}/progress`)
    assert.equal(card.decisionTier, 'L0')
    assert.equal(card.status, 'awaiting_merge_approval')
    assert.deepEqual(card.files, [file])
    assert.equal(card.hasDiff, true)
    assert.equal(card.nodes[0].agentId, 'codex')
    assert.doesNotMatch(
      JSON.stringify(card),
      /上次提及|运费例子|private.ts|export const|workspacePath|attachments/
    )
    assert.equal(pending.orchestration.decisionTier, 'L0')
    assert.equal(pending.orchestration.verificationTier, 'V1')
    assert.deepEqual(pending.orchestration.plan.nodes[0].writeScope, [file])
    assert.equal(seen.length, 1)
    assert.match(seen[0], /上次提及 other.mjs/)
    assert.match(seen[0], /运费例子/)
    assert.equal(await readFile(path.join(workspacePath, file), 'utf8'), before)
    assert.equal((await launch()).task.id, task.id)
    await restart()
    const [job] = (await request(`${room}/room`)).channel.tasks
    assert.equal(job.id, task.id)
    assert.equal(job.executionThread, '')
    assert(job.createdAt)
    assert.equal((await launch()).task.id, task.id)
    assert.equal(seen.length, 1)
  })

for (const native of [true, false])
  for (const reply of ['hold', 'unknown'] as const)
    test(`conversation L0 / ${reply} stops once without draft or auto-repair (native=${native})`, async (t) => {
      const { seen, request, launch, workspacePath, restart } = await setup(t, 'group', native, reply)
      const { task } = await launch()
      const route = `${tasks}/${task.id}`
      const { orchestration: state } = await waitFor(request, route, 'blocked', 18000)
      const unknown = reply === 'unknown'
      assert.equal(state.blockedReason, unknown ? 'EXTERNAL_OUTCOME_UNKNOWN' : 'WORKER_REQUESTED_HOLD')
      assert.equal(state.decisionTier, 'L0')
      assert.equal(state.invocations.length, 1)
      const [call] = state.invocations
      assert.equal(call.status === 'unknown', unknown)
      if (!unknown) {
        assert.equal(call.providerCallState, 'executed')
        assert.deepEqual(call.usage, { input: 15, output: 5 })
      }
      assert.equal(state.nodeStates[call.nodeId].status, 'blocked')
      assert.equal(state.repairs?.length ?? 0, 0)
      assert.equal(state.documents?.[file], undefined)
      assert.equal(state.outputs?.[call.nodeId], undefined)
      assert.equal((await request(`${route}/progress`)).hasDiff, false)
      assert(seen[0].includes(holdMarker))
      await restart()
      assert.equal((await launch()).task.id, task.id)
      assert.equal(seen.length, 1)
      assert.equal(await readFile(path.join(workspacePath, file), 'utf8'), before)
    })

test('conversation stops on a complete unchanged draft without demanding an edit', async (t) => {
  const { seen, request, launch, workspacePath } = await setup(t, 'group', false, 'unchanged')
  const { task } = await launch()
  const route = `${tasks}/${task.id}`
  const { orchestration: state } = await waitFor(request, route, 'blocked', 18000)
  assert.equal(state.blockedReason, 'UNCHANGED_SUBMISSION')
  assert.equal(seen.length, 1)
  assert.equal(state.repairs?.length ?? 0, 0)
  const card = await request(`${route}/progress`)
  assert.equal(card.hasDiff, false)
  assert.equal(card.targeted[0].status, 'failed')
  assert.match(card.targeted[0].detail, /与原文件相同/)
  assert.equal(await readFile(path.join(workspacePath, file), 'utf8'), before)
})

test('execution requires a current local grant, exact membership and visible in-room references', async (t) => {
  const { request, launch, body, history, seen, room, bind } = await setup(t, 'group')
  const send = (patch: object) =>
    launch({ ...body, idempotencyKey: randomUUID(), conversation: { ...body.conversation, ...patch } })
  await request(tasks, body, 403)
  await assert.rejects(send({ history: ['other-room'] }), { code: 'HISTORY_CHANGED' })
  await assert.rejects(send({ history: [history[0], history[0]] }), { code: 'INVALID_HISTORY' })
  await assert.rejects(send({ thread: 'unrelated' }), { code: 'THREAD_CHANGED' })
  await assert.rejects(launch({ ...body, workspacePath: path.dirname(body.workspacePath ?? '') }), {
    code: 'BINDING_CHANGED',
  })
  await assert.rejects(launch({ ...body, channelRevision: 2 }), { code: 'BINDING_CHANGED' })
  await assert.rejects(launch({ ...body, planning: { ...body.planning, files: ['other.mjs'] } }), {
    code: 'INVALID_EXECUTION_SCOPE',
  })
  await assert.rejects(
    send({ attachments: Array.from({ length: 3 }, () => ({ name: 'f.txt', text: 't'.repeat(24000) })) }),
    { code: 'INVALID_EXECUTION_FILES' }
  )
  for (const name of ['.env', 'token.pem', 'credential.txt', '../item.md', 'file\u0001.md'])
    await assert.rejects(send({ attachments: [{ name, text: 'sample' }] }), {
      code: 'INVALID_EXECUTION_FILES',
    })
  await request(`${room}/preferences`, { action: 'history', value: false })
  await assert.rejects(send({}), { code: 'INVALID_HISTORY' })
  await request(`${room}/preferences`, { action: 'history', value: true })
  await request(`${room}/preferences`, { action: 'visibility', key: history.at(-1), value: true })
  await assert.rejects(send({}), { code: 'HISTORY_CHANGED' })
  await bind()
  await assert.rejects(send({ history: [] }), { code: 'BINDING_CHANGED' })
  assert.equal(seen.length, 0)
  assert.equal((await request(`${room}/room`)).channel.tasks.length, 0)
})

test('execution preview uses the exact submitted excerpt and excludes replies based on private quotes and topic roots', () => {
  assert.equal(executionExcerpt('问题\n〔本轮附件 · draft.md〕'), '问题')
  const prefix = '单'.repeat(2498)
  assert.equal(executionExcerpt(`${prefix}🚚超出`), `${prefix}🚚`)
  assert.equal(executionExcerpt(`${prefix}单🚚`), `${prefix}单`)
  const question = { kind: 'ask', text: '问题', thread: 'root' }
  const reply = { kind: 'reply', text: '答复', thread: 'root', quote: 'q' }
  const root = { kind: 'ask', text: '话题' }
  const rows = new Map<string, Parameters<typeof shareableHistory>[0]>([
    ['q', question],
    ['root', root],
  ])
  assert(shareableHistory(reply, 'root', rows))
  for (const restricted of [
    { kind: 'note' },
    { quote: 'private' },
    { collapsed: true },
    { unconfirmed: true },
    { profile: { exploration: {} } },
  ]) {
    rows.set('root', { ...root, ...restricted })
    assert(!shareableHistory(reply, 'root', rows))
  }
  rows.set('root', { kind: 'reply', text: '答', quote: 'parent' })
  assert(!shareableHistory(reply, 'root', rows))
  rows.set('parent', root)
  assert(shareableHistory(reply, 'root', rows))
  rows.set('q', { ...question, quote: 'private' })
  assert(!shareableHistory(reply, 'root', rows))
})

test('only an unambiguous complete relative path is offered for direct modification', () => {
  assert.equal(explicitTarget('调整 「src/menu.ts」 的布局。'), 'src/menu.ts')
  assert.equal(explicitTarget('修改 ./src/menu.ts 并检查 src/menu.ts'), 'src/menu.ts')
  for (const cmd of [
    '改 C:\\src\\menu.ts',
    '../src/a.js',
    '/etc/x.js',
    'src/.hidden/a.js',
    '调整 a.ts 和 b.ts',
    '修改页面样式',
  ])
    assert.equal(explicitTarget(cmd), undefined)
})

test('execution excludes answers derived from hidden, withdrawn or restricted input and unresolved sends', async (t) => {
  const { workspacePath, request, launch, body, history, seen, room } = await setup(t)
  const send = (ids: string[]) =>
    launch({ ...body, idempotencyKey: randomUUID(), conversation: { ...body.conversation, history: ids } })
  const [ask, reply] = history
  const db = new DatabaseSync(path.join(path.dirname(workspacePath), 'orchestration.sqlite'))
  try {
    // The original question may be outside of the selected six-message window.
    const edit = db.prepare('UPDATE core_room SET profile=?, hidden=?, kind=? WHERE id=?')
    for (const [profile, hidden, kind] of [
      [null, 1, 'ask'],
      [null, 0, 'withdrawn'],
      [JSON.stringify({ libraryCount: 1 }), 0, 'ask'],
      [JSON.stringify({ exploration: {} }), 0, 'ask'],
    ] as const) {
      edit.run(profile, hidden, kind, ask)
      await assert.rejects(send([reply]), { code: 'HISTORY_CHANGED' })
    }
    edit.run(null, 0, 'ask', ask)
    db.prepare('UPDATE core_room SET quote=? WHERE id=?').run('local-note', ask)
    await assert.rejects(send([ask]), { code: 'HISTORY_CHANGED' })
    await assert.rejects(send([reply]), { code: 'HISTORY_CHANGED' })
    db.prepare('UPDATE core_room SET quote=NULL WHERE id=?').run(ask)
    db.prepare('UPDATE core_room SET text=? WHERE id=?').run('临时文件\n〔本轮附件 · source.txt〕', ask)
    await assert.rejects(send([reply]), { code: 'HISTORY_CHANGED' })
    db.prepare('DELETE FROM core_room WHERE id=?').run(reply)
    assert.equal((await request(`${room}/room`)).messages[0].unconfirmed, true)
    await assert.rejects(send([ask]), { code: 'HISTORY_CHANGED' })
  } finally {
    db.close()
  }
  assert.deepEqual(seen, [])
})

test('direct launch accepts a visible answer whose question precedes the requested history', async (t) => {
  const { launch, body, history, seen, request } = await setup(t)
  const { task } = await launch({ ...body, conversation: { ...body.conversation, history: [history[1]] } })
  await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval', 18000)
  assert.equal(seen.length, 1)
  assert.match(seen[0], /约定按箱计费/)
  assert.doesNotMatch(seen[0], /上次提及/)
})

test('attachment names use the same Unicode and privacy checks in the composer and host', () => {
  assert.equal(validAttachmentName('运输单📦.txt'), true)
  assert.equal(validAttachmentName('a\ud820.txt'), false)
  assert.equal(validAttachmentName('b\udf12.txt'), false)
  assert.equal(validAttachmentName('c\u0000.txt'), false)
  assert.equal(validAttachmentName('notes.key'), false)
})

test('global read-only and conflicting scopes never dispatch a writer even with forged planning', async (t) => {
  const { body, launch, seen } = await setup(t)
  for (const command of [
    '先不要修改任何文件，只解释怎么修改 shipping.mjs',
    '修改 shipping.mjs，等我确认再改',
    '我只是想知道怎么修改 shipping.mjs',
  ]) {
    await assert.rejects(launch({ ...body, idempotencyKey: randomUUID(), command }), {
      code: 'READ_ONLY_INTENT',
    })
  }
  await assert.rejects(
    launch({ ...body, idempotencyKey: randomUUID(), command: '修改 shipping.mjs，再让猫猫复查一遍' }),
    { code: 'REVIEWER_REQUIRED' }
  )
  assert.equal(seen.length, 0)
})

const companion = 'checks/postage.spec.mts'
const testSource = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { fee } from '../shipping.mjs'",
  "test('private-companion-sentinel',()=>{ assert.equal(fee,8); assert.throws(()=>fetch(),{code:'NETWORK_BLOCKED'}) })",
].join('\n')
async function reviewFixture(t: TestContext, flags: object, native = true, withImports = false) {
  const api = await setup(t, native ? 'direct' : 'group', native)
  const testPath = path.join(api.workspacePath, companion)
  await mkdir(path.dirname(testPath), { recursive: true })
  const modulePath = path.join(api.workspacePath, 'rates.mjs')
  if (withImports) await writeFile(modulePath, 'export const target = 8 // local-rate-sentinel')
  await writeFile(
    testPath,
    withImports ? `${testSource}\nimport {target} from '../rates.mjs'\nassert.equal(fee,target)` : testSource
  )
  const { task } = await api.launch({ ...api.body, conversation: { ...api.body.conversation, ...flags } })
  const route = `${tasks}/${task.id}`
  const pending = task
  const approve = (options: object) =>
    api.desktopProject({
      action: 'approval',
      id: task.id,
      body: {
        expectedUpdatedAt: pending.updatedAt,
        idempotencyKey: randomUUID(),
        gate: 'plan',
        planHash: pending.orchestration.planHash,
        planVersion: 1,
        decision: 'approve',
        ...options,
      },
    })
  return { ...api, testPath, pending, approve, route, modulePath }
}

for (const native of [true, false])
  test(`desktop checks / explicit companion is bound before approval and runs offline after restart (native=${native})`, async (t) => {
    const api = await reviewFixture(
      t,
      { runCompanion: true, companionTest: companion, ...(native && { projectTypes: true }) },
      native
    )
    const { orchestration: s } = api.pending
    assert.equal(s.status, 'awaiting_approval')
    const stamp = s.planning.companionTest
    assert.equal(stamp.path, companion)
    assert.match(stamp.hash, /^[0-9a-f]{64}$/)
    assert.equal(s.planning.projectTypes, native ? true : undefined)
    assert(!s.project.source)
    const grant = native ? { reviewedProjectTypes: true } : {}
    await assert.rejects(api.approve(grant), { code: 'COMPANION_APPROVAL' })
    await assert.rejects(api.approve({ ...grant, reviewedCompanion: { ...stamp, hash: '0'.repeat(64) } }), {
      code: 'COMPANION_APPROVAL',
    })
    if (native)
      await assert.rejects(api.approve({ reviewedCompanion: stamp }), { code: 'PROJECT_TYPES_APPROVAL' })
    assert.equal(api.seen.length, 0)
    await api.restart()
    await api.approve({ ...grant, reviewedCompanion: stamp })
    const pending = await waitFor(api.request, api.route, 'awaiting_merge_approval', 30000)
    const card = await api.request(`${api.route}/progress`)
    assert.equal(pending.orchestration.project.companions[companion], stamp.hash)
    assert(!Object.hasOwn(pending.orchestration.project.source, companion))
    assert.doesNotMatch(JSON.stringify(api.seen), /private-companion-sentinel/)
    assert.equal(await readFile(api.testPath, 'utf8'), testSource)
    const check = card.targeted.find((c: { kind: string }) => c.kind === 'companion')
    assert.equal(check.status, 'passed')
    assert.equal(check.tests, 1)
    assert.match(check.detail, /postage\.spec\.mts/)
    assert.equal(api.seen.length, 1)
  })

test('desktop checks / project types alone require explicit approval', async (t) => {
  const api = await reviewFixture(t, { projectTypes: true })
  assert.equal(api.pending.orchestration.status, 'awaiting_approval')
  await assert.rejects(api.approve({}), { code: 'PROJECT_TYPES_APPROVAL' })
  assert.equal(api.seen.length, 0)
  await api.approve({ reviewedProjectTypes: true })
  await waitFor(api.request, api.route, 'awaiting_merge_approval', 30000)
})

test('desktop checks / a changed test cannot be substituted between creation and approval', async (t) => {
  const api = await reviewFixture(t, { runCompanion: true, companionTest: companion })
  const reviewedCompanion = api.pending.orchestration.planning.companionTest
  await writeFile(api.testPath, `${testSource}\n// changed`)
  await assert.rejects(api.approve({ reviewedCompanion }), { code: 'WORKSPACE_CHANGED' })
  assert.equal(api.seen.length, 0)
})

const localImports = { runCompanion: true, companionTest: companion, reviewCompanionImports: true }
test('desktop checks / a local-only test import needs exact approval and is never added to the prompt', async (t) => {
  const api = await reviewFixture(t, localImports, false, true)
  const { companionTest: stamp } = api.pending.orchestration.planning
  assert.equal(stamp.modules.length, 1)
  assert.equal(stamp.modules[0].path, 'rates.mjs')
  assert.match(stamp.modules[0].hash, /^[0-9a-f]{64}$/)
  await assert.rejects(api.approve({ reviewedCompanion: { path: stamp.path, hash: stamp.hash } }), {
    code: 'COMPANION_APPROVAL',
  })
  const wrong = structuredClone(stamp)
  wrong.modules[0].hash = '0'.repeat(64)
  await assert.rejects(api.approve({ reviewedCompanion: wrong }), { code: 'COMPANION_APPROVAL' })
  assert.equal(api.seen.length, 0)
  await api.restart()
  await api.approve({ reviewedCompanion: stamp })
  const task = await waitFor(api.request, api.route, 'awaiting_merge_approval', 30000)
  const card = await api.request(`${api.route}/progress`)
  const check = card.targeted.find((c: { kind: string }) => c.kind === 'companion')
  assert.equal(check.status, 'passed')
  assert.equal(check.passedTests, 1)
  assert(!Object.hasOwn(task.orchestration.project.source, 'rates.mjs'))
  assert.doesNotMatch(JSON.stringify(api.seen), /private-companion-sentinel|local-rate-sentinel/)
})

test('desktop checks / pinned local-only module changes invalidate a pending plan', async (t) => {
  const api = await reviewFixture(t, localImports, true, true)
  const reviewedCompanion = api.pending.orchestration.planning.companionTest
  await writeFile(api.modulePath, 'export const target = 9')
  await assert.rejects(api.approve({ reviewedCompanion }), { code: 'WORKSPACE_CHANGED' })
  assert.equal(api.seen.length, 0)
})
