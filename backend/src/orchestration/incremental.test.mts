import assert from 'node:assert/strict'
import { link, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import type { JobRecord } from '../contracts.mjs'
import { required } from '../required.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { previewWriteback, type WritebackReview } from './incremental.mts'
import { applyProject, snapshot } from './project.mts'
import { taskFixture } from './sparseFixture.mts'
import { hash } from './taskDefinition.mts'
import { recoverWrite, type WriteJournal } from './writeback.mts'

const file = 'index.txt'
const base = 'first\nsecond\nthird\nfourth\n'
const left = base.replace('first', 'disk')
const right = base.replace('fourth', 'agent')
const merged = left.replace('fourth', 'agent')
const options = { protectedPaths: [] }
async function start(t: TestContext) {
  const f = await fixture(t, null, {
    localAgents: [
      {
        agentId: 'a',
        modelId: 'a',
        health: { status: 'available' },
        capabilities: { tags: ['text'] },
        run: () => ({ status: 'succeeded', summary: `<<<FILE: ${file}>>>\n${right}<<<END_FILE>>>` }),
      },
    ],
  })
  const dest = path.join(f.input.workspacePath, file)
  const ref = path.join(f.input.workspacePath, 'ref.txt')
  await writeFile(dest, base)
  await writeFile(ref, 'read only')
  const { task } = await f.request(
    tasks,
    { ...f.input, project: { strategy: 'single', files: [file], references: ['ref.txt'], members: ['a'] } },
    201
  )
  const route = `${tasks}/${task.id}`
  const planned = await waitFor(f.request, route, 'awaiting_approval')
  await f.request(`${route}/approval`, {
    idempotencyKey: 'plan',
    expectedUpdatedAt: planned.updatedAt,
    decision: 'approve',
    gate: 'plan',
    planVersion: planned.orchestration.planVersion,
    planHash: planned.orchestration.planHash,
  })
  const ready: JobRecord = await waitFor(f.request, route, 'awaiting_merge_approval')
  const body = {
    idempotencyKey: 'write',
    expectedUpdatedAt: ready.updatedAt,
    decision: 'approve',
    gate: 'merge',
    subjectHash: ready.orchestration.subjectHash,
  }
  const preview = async (extra = {}) =>
    (await f.desktopProject({
      action: 'writebackPreview',
      id: ready.id,
      body: { ...body, ...extra },
    })) as Omit<Awaited<ReturnType<typeof previewWriteback>>, 'targets'>
  const approve = async (reviewedWriteback: WritebackReview) =>
    (await f.desktopProject({ action: 'approval', id: ready.id, body: { ...body, reviewedWriteback } })) as {
      task: JobRecord
    }
  return { ...f, ref, dest, body, ready, preview, approve, route }
}

test('增量交付 / 未改动的只读文件删除不阻塞交付，最终审批幂等', async (t) => {
  const { route, request, body, dest, ready, ref } = await start(t)
  await unlink(ref)
  assert.equal((await request(route)).task.replan, undefined)
  const first = await request(`${route}/approval`, body)
  assert.deepEqual(await request(`${route}/approval`, body), first)
  assert.equal(first.task.orchestration.status, 'completed')
  assert.equal(await readFile(dest, 'utf8'), ready.orchestration.documents[file])
})

test('增量交付 / 预览和桌面确认分别绑定磁盘、最终内容及版本，过期或越权均不写入', async (t) => {
  const { route, request, body, preview, approve, ready, dest, restart } = await start(t)
  await writeFile(dest, left)
  const view = await preview()
  const review = required(view.review, 'review')
  assert.equal(view.pending, undefined)
  const expected = ready.orchestration.documents[file].replace('first', 'disk')
  assert.deepEqual(view.revisions, [{ file, before: left, after: expected }])
  assert.notEqual(review.subjectHash, body.subjectHash)
  assert.equal(review.subjectHash, hash({ [file]: expected }))
  assert.equal((await request(`${route}/approval`, body, 409)).code, 'WRITEBACK_REVIEW_REQUIRED')
  await request(`${route}/approval`, { ...body, reviewedWriteback: review }, 403)
  await assert.rejects(approve({ ...review, subjectHash: 'wrong' }), { code: 'WRITEBACK_REVIEW_REQUIRED' })
  await writeFile(dest, left.replace('disk', 'new disk'))
  await assert.rejects(approve(review), { code: 'WRITEBACK_REVIEW_REQUIRED' })
  assert.equal(await readFile(dest, 'utf8'), left.replace('disk', 'new disk'))
  await writeFile(dest, left)
  await restart()
  const accepted = await approve(review)
  assert.equal(accepted.task.orchestration.status, 'completed')
  assert.equal(accepted.task.orchestration.subjectHash, review.subjectHash)
  assert.equal(accepted.task.orchestration.approvals.at(-1)?.candidateHash, body.subjectHash)
  assert.equal(accepted.task.orchestration.approvals.at(-1)?.subjectHash, review.subjectHash)
  assert.equal(accepted.task.orchestration.documents[file], expected)
  assert.equal(accepted.task.orchestration.project.writebackSource?.[file], left)
  assert.equal(accepted.task.orchestration.invocations.length, ready.orchestration.invocations.length)
  assert.equal(hash(await approve(review)), hash(accepted))
  assert.equal(await readFile(dest, 'utf8'), expected)
})

test('增量交付 / 真冲突逐段选择，保留其他外部行，重复或伪造选择无效', async (t) => {
  const { preview, approve, ready, dest } = await start(t)
  const outside = left.replace('fourth', 'both changed')
  await writeFile(dest, outside)
  const first = await preview()
  const conflicts = required(first.pending, 'conflict')[0].conflicts
  assert.equal(conflicts.length, 1)
  const conflict = conflicts[0]
  assert.deepEqual(
    conflict.options.map((v) => v.nodeId),
    ['disk', 'agent']
  )
  const select = { id: conflict.id, nodeId: 'agent' }
  for (const choices of [[], [select, select], [{ ...select, nodeId: 'invented' }]])
    await assert.rejects(preview({ choices, diskHash: first.diskHash }), {
      code: 'WRITEBACK_REVIEW_REQUIRED',
    })
  const choices = [select]
  const view = await preview({ choices, diskHash: first.diskHash })
  assert.equal(await readFile(dest, 'utf8'), outside)
  await approve(required(view.review, 'accepted'))
  assert.equal(await readFile(dest, 'utf8'), ready.orchestration.documents[file].replace('first', 'disk'))
})

async function isolated(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-merge-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const dest = path.join(root, file)
  await writeFile(dest, base)
  await writeFile(path.join(root, 'untouched.txt'), 'original')
  const files = [file, 'untouched.txt']
  const documents = { [file]: right, 'untouched.txt': 'original' }
  const task = taskFixture({
    id: 'task',
    workspacePath: root,
    updatedAt: 'now',
    orchestration: {
      status: 'awaiting_merge_approval',
      subjectHash: hash(documents),
      plan: { nodes: [{ writeScope: files }] },
      project: { files, references: [] },
      documents,
    },
  })
  Object.assign(task.orchestration.project, await snapshot(task, options))
  await writeFile(dest, left)
  return { root, task, dest }
}

test('增量交付 / 仅核对有改动的路径，未修改的已授权项目文件即使替换成硬链接也不触碰', async (t) => {
  const { root, task, dest } = await isolated(t)
  const retained = path.join(root, 'untouched.txt')
  await writeFile(retained, 'new')
  await link(retained, path.join(root, 'another.txt'))
  const view = await previewWriteback(task, options)
  assert.equal(view.targets.length, 1)
  assert.deepEqual(view.revisions, [{ file, before: left, after: merged }])
  await link(dest, path.join(root, 'linked.txt'))
  await assert.rejects(previewWriteback(task, options), /硬链接/)
  assert.equal(await readFile(retained, 'utf8'), 'new')
})

test('增量交付 / 合并写回中断从 WAL 恢复磁盘版，不能回退到任务旧基线', async (t) => {
  const { root, task, dest } = await isolated(t)
  const review = required((await previewWriteback(task, options)).review, 'review')
  let record: WriteJournal | undefined
  const save = (row: WriteJournal) => {
    record = structuredClone(row)
  }
  const store = {
    beginWrite: save,
    saveWrite: save,
    dropWrite() {
      record = undefined
    },
  }
  const input = {
    expectedUpdatedAt: task.updatedAt,
    gate: 'merge',
    decision: 'approve',
    subjectHash: task.orchestration.subjectHash,
    reviewedWriteback: review,
  }
  await applyProject(task, options, [], { store, actor: 'desktop', input })
  assert.equal(await readFile(dest, 'utf8'), merged)
  const row = required(record, 'record')
  const altered = structuredClone(row)
  required(altered.revisions, 'revisions')[0].before = 'forged'
  await assert.rejects(recoverWrite(task, altered, store, options), { code: 'WRITEBACK_CONFLICT' })
  assert.equal(await recoverWrite(task, row, store, options), true)
  assert.equal(await readFile(dest, 'utf8'), left)
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.startsWith('.neko-stage-')),
    []
  )
})

test('增量交付 / 外部删除保留为空缺，重建需明确选择，文件恢复后旧裁决失效', async (t) => {
  const { task, dest } = await isolated(t)
  await unlink(dest)
  const view = await previewWriteback(task, options)
  const { id } = required(view.pending, 'pending')[0].conflicts[0]
  for (const nodeId of ['disk', 'agent']) {
    const selection = [{ id, nodeId }]
    const result = await previewWriteback(task, options, selection, view.diskHash)
    assert.deepEqual(result.revisions, [{ file, before: null, after: nodeId === 'agent' ? right : null }])
    await assert.rejects(readFile(dest), { code: 'ENOENT' })
  }
  await writeFile(dest, base)
  await assert.rejects(previewWriteback(task, options, [{ id, nodeId: 'agent' }], view.diskHash), {
    code: 'WRITEBACK_REVIEW_REQUIRED',
  })
})

test('增量交付 / 越权路径、受保护文件、基线损坏、非文本内容均不能生成写入确认', async (t) => {
  const { task, dest } = await isolated(t)
  const node = task.orchestration.plan.nodes[0]
  const scope = node.writeScope
  node.writeScope = []
  await assert.rejects(previewWriteback(task, options), { code: 'INCOMPLETE_DELIVERY' })
  node.writeScope = scope
  await assert.rejects(previewWriteback(task, { protectedPaths: [dest] }), /禁止/)
  await writeFile(dest, Buffer.from([0xff, 0]))
  await assert.rejects(previewWriteback(task, options), { code: 'INVALID_SOURCE' })
  task.orchestration.project.source[file] = 'tampered'
  await assert.rejects(previewWriteback(task, options), { code: 'INCOMPLETE_DELIVERY' })
})
