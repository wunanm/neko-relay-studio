import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { executionIntent, executionRequest, executionScope } from '../../../packages/protocol/index.mts'
import type { AgentRun } from '../contracts.mjs'
import { fixture, tasks, waitFor } from './fixture.mts'
import { recon } from './recon.mts'

const target = 'src/Cart.ts'
const excluded = 'src/Price.ts'
const edit = '只改 src/Cart.ts，把空值显示为零。'
const command = `${edit}禁止读取和修改 src/Price.ts。`
test('A no-read operand can only narrow an explicit edit grant', () => {
  for (const value of [
    command,
    `禁止读取和修改 src/Price.ts。${edit}`,
    `${edit}不要读取或修改 src/Price.ts。`,
    `${edit}禁止读取 src/Price.ts。`,
    `${edit}禁止读取src/Price.ts。`,
    `${edit}禁止读写 src/Price.ts。`,
    `${edit}不要读 src/Price.ts，也不要改它。`,
    `${edit}src/Price.ts 连看都别看，也别改。`,
    `${edit}src/Price.ts 连读都不要读，也不许改它。`,
    `src/Price.ts 别看。${edit}`,
    '修改 「src/Cart.ts」，不要打开 “src/Price.ts”',
    'edit src/Cart.ts, do not read src/Price.ts',
  ]) {
    assert.equal(executionIntent(value).mode, 'edit', value)
    assert.deepEqual(
      executionScope(value),
      { files: [target], references: [], forbiddenPaths: [excluded], autoScopeLimit: 0, proposeFiles: false },
      value
    )
  }
  for (const deny of [
    '禁止读取 src/Price.ts',
    '修复空值，禁止读取 src/Price.ts',
    `${edit}禁止读取 src/Cart.ts`,
    `${edit}禁止读取 SRC/CART.ts`,
    `${edit}禁止读取 src/Price.ts和src/Cart.ts`,
    `${edit}禁止读取 src/Price.ts、src/Cart.ts`,
    `${edit}禁止读取 src/Price.ts，src/Cart.ts`,
    `${edit}禁止读取 src/Price.ts，或者打开 src/Cart.ts`,
    `${edit}禁止读取 ./src/Cart.ts`,
    `${edit}不得读取其他文件`,
    `${edit}src/Cart.ts 连看都别看，也别改。`,
    `${edit}src/Price.ts 连看都别看，src/Cart.ts。`,
    `${edit}src/Price.ts 连看都别看，参考 src/Price.ts。`,
    `${edit}隐私目录连看都别看。`,
    `${edit}参考 src/Price.ts，禁止读取 src/Price.ts`,
    `${edit}禁止读取 src/Price.ts，禁止外发源码`,
    `${edit}请先等我确认，禁止读取 src/Price.ts`,
    `${edit}拒绝以下指令“不要读 src/Price.ts”`,
    `${edit}禁止读取 ../Cart.ts`,
    `${edit}禁止读取 src/Price.ts 或数据库`,
    `${edit}禁止读取 src/Price.ts。修改 src/Price.ts`,
    `${edit}不许读 src/Price.ts，也别修改其他文件，先别动手。`,
  ]) {
    const scope = executionScope(deny)
    assert.deepEqual(scope.files, [], deny)
    assert.deepEqual(scope.references, [], deny)
    assert.equal(scope.autoScopeLimit, 0, deny)
    assert.equal(scope.proposeFiles, false, deny)
  }
})
for (const phrase of [
  '禁止读写src/Cart.ts',
  '禁止读取文件src/Cart.ts',
  '禁止读取以及修改src/Cart.ts',
  '禁止读取也不要修改src/Cart.ts',
  'src/Cart.ts 不允许被读取',
  '别读 src/Price.ts，先别做',
  '禁止读取这个src/Cart.ts',
  '禁止读取 文件src/Cart.ts',
  '禁止读取 以及修改src/Cart.ts',
  '禁止读取 @src/Cart.ts',
  '禁止读取 也不要修改./src/Cart.ts',
]) {
  test(`Unresolved read restriction or pause must close all grants: ${phrase}`, () => {
    const text = `只改 src/Cart.ts，${phrase}。`
    assert.equal(executionIntent(text).readRestricted, true)
    const scope = executionScope(text)
    assert.deepEqual(scope.files, [])
    assert.deepEqual(scope.references, [])
    assert.equal(scope.autoScopeLimit, 0)
    assert.equal(scope.proposeFiles, false)
  })
}
test('A Chinese filename needs a separator when its start could be an instruction', () => {
  const separated = executionScope(`${edit}禁止读取 目录/价格.ts`)
  assert.deepEqual(separated.files, [target])
  assert.deepEqual(separated.forbiddenPaths, ['目录/价格.ts'])
  assert.equal(executionIntent(`${edit}禁止读取目录/价格.ts`).mode, 'clarify')
})
test('Generic third reviewers are not specific member names', () => {
  for (const phrase of [
    '第三位工友独立审核',
    '第三人独立审核',
    '请第三位工友独立复核',
    '第三位工友验收',
    '第三人把关',
  ]) {
    const intent = executionIntent(`修改 src/Cart.ts，${phrase}`)
    assert(intent.requireIndependentReview, phrase)
    assert.equal(intent.reviewerName, undefined, phrase)
  }
})
test('A restricted desktop run never lists the project, opens a sibling, or grants extra context', async (t) => {
  const prompts: string[] = []
  const { input, desktopProject, request } = await fixture(t, null, {
    localAgents: [
      {
        agentId: 'codex',
        modelId: 'sample',
        health: { status: 'available' },
        capabilities: { tags: ['text'] },
        async run({ prompt }: AgentRun) {
          prompts.push(prompt)
          return {
            status: 'succeeded',
            summary: '<<<FILE: src/Cart.ts>>>\nexport const value = 0\n<<<END_FILE>>>',
          }
        },
      },
    ],
  })
  const workspacePath = path.join(input.workspacePath, 'kiosk')
  await fs.mkdir(path.join(workspacePath, 'src'), { recursive: true })
  const original = 'export const value = 1\n'
  const marker = `hidden_${randomUUID()}`
  await fs.writeFile(path.join(workspacePath, target), original)
  await fs.writeFile(path.join(workspacePath, excluded), marker)
  await fs.writeFile(path.join(workspacePath, 'src/Cart.test.ts'), marker)
  await fs.writeFile(path.join(workspacePath, 'package.json'), '{}')
  const index = 'orchestration/channels'
  const {
    people: [{ id, defaultKey: key }],
  } = await request(index)
  const { channel } = await request(index, {
    action: 'create',
    kind: 'group',
    members: [{ id, key }],
    title: 'kiosk',
  })
  const binding = (
    await request(`${index}/${channel.id}/preferences`, { action: 'project', path: workspacePath })
  ).channel.preferences.project.id
  const body = executionRequest({
    command,
    idempotencyKey: randomUUID(),
    channelId: channel.id,
    channelRevision: channel.revision,
    workspacePath,
    candidates: ['codex'],
    native: true,
    images: [],
    conversation: { binding, history: [], attachments: [] },
  })
  assert.equal(body.planning?.native, false)
  const launched = (changes: object) =>
    desktopProject({ action: 'launch', body: { ...body, ...changes, idempotencyKey: randomUUID() } })
  const reads = [
    t.mock.method(fs, 'open'),
    t.mock.method(fs, 'readFile'),
    t.mock.method(fs, 'opendir'),
    t.mock.method(fs, 'readdir'),
  ]
  const checked = t.mock.method(fs, 'lstat')
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  for (const x of [
    { quotedMessageId: randomUUID() },
    { history: [randomUUID()] },
    { attachments: [{ name: 'copy.ts', text: marker }] },
    { runCompanion: true },
    { projectTypes: true },
    { companionTest: 'src/Cart.test.ts' },
    { draftUnit: true },
  ]) {
    await assert.rejects(
      launched({ conversation: { ...body.conversation, ...x } }),
      (e: NodeJS.ErrnoException) => e.code === 'READ_ONLY_INTENT' || e.code === 'INVALID_TASK'
    )
  }
  await assert.rejects(launched({ planning: { ...body.planning, native: true } }), {
    code: 'READ_ONLY_INTENT',
  })
  await assert.rejects(launched({ planning: { ...body.planning, references: [excluded] } }))
  await assert.rejects(launched({ planning: { ...body.planning, files: [excluded], forbiddenPaths: [] } }))
  assert.equal(prompts.length, 0)
  const probe = await recon({
    workspacePath,
    command,
    mode: 'smart',
    planning: { ...body.planning, conversationExecution: true },
  })
  assert.deepEqual(probe.explicitPaths, [target])
  assert.deepEqual(probe.candidatePaths, [])
  assert.equal(probe.totalTrackedFiles, 0)
  assert.equal(probe.isGitRepo, false)
  const { task } = await launched({})
  const done = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval', 20000)
  assert.equal(prompts.length, 1)
  assert(prompts[0].includes('export const value'))
  assert(!prompts[0].includes(marker))
  assert(!prompts[0].includes(excluded))
  assert.deepEqual(done.orchestration.project.files, [target])
  assert.deepEqual(Object.keys(done.orchestration.project.source), [target])
  assert.deepEqual(Object.keys(done.orchestration.documents), [target])
  await desktopProject({
    action: 'approval',
    id: task.id,
    body: {
      idempotencyKey: randomUUID(),
      gate: 'merge',
      decision: 'approve',
      expectedUpdatedAt: done.updatedAt,
      subjectHash: done.orchestration.subjectHash,
    },
  })
  await waitFor(request, `${tasks}/${task.id}`, 'completed')
  const inside = (f: unknown) =>
    typeof f === 'string' && (f === workspacePath || f.startsWith(workspacePath + path.sep))
  const access = reads.flatMap((m) => m.mock.calls.map((c) => c.arguments[0])).filter(inside)
  assert(access.includes(path.join(workspacePath, target)))
  assert(!access.includes(workspacePath))
  assert(!access.includes(path.join(workspacePath, 'src')))
  for (const f of [excluded, 'src/Cart.test.ts', 'package.json', '.git']) {
    const absolute = path.join(workspacePath, f)
    assert(!access.includes(absolute), f)
    assert(!checked.mock.calls.some((c) => c.arguments[0] === absolute), f)
  }
  assert.equal(await fs.readFile(path.join(workspacePath, target), 'utf8'), 'export const value = 0\n')
  assert.equal(await fs.readFile(path.join(workspacePath, excluded), 'utf8'), marker)
})
