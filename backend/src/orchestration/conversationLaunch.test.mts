import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { fixture, tasks, waitFor } from './fixture.mts'
import {
  executionExcerpt,
  executionRequest,
  explicitTarget,
  validAttachmentName,
  shareableHistory,
} from '../../../packages/protocol/index.mts'
import type { AgentRun } from '../contracts.mjs'

const index = 'orchestration/channels'
const file = 'shipping.mjs'
const before = 'export const fee = 4\n'
const after = 'export const fee = 8\n'
async function setup(t: TestContext, kind = 'direct', native = true) {
  const seen: string[] = []
  const member = {
    agentId: 'codex',
    modelId: 'demo',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run(req: AgentRun) {
      if (req.kind === 'consultation') return { status: 'succeeded', summary: '约定按箱计费' }
      seen.push(req.prompt)
      return { status: 'succeeded', summary: `<<<FILE: shipping.mjs>>>\n${after}<<<END_FILE>>>` }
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
  return { seen, request, launch, workspacePath, body, history, room, bind, create, restart }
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
  const prefix = '单'.repeat(998)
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
