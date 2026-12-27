import { stateFixture } from './sparseFixture.mts'
import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { writeFile, readFile, mkdir } from 'node:fs/promises'
import { fixture, tasks, waitFor } from './fixture.mts'
import { reviewSettings, reviewBatches, verifyReview } from './reviewBatches.mts'
import { names } from './project.mts'

test('large review is explicitly scoped and old task limits stay unchanged', () => {
  const paths = Array.from({ length: 35 }, (_, i) => `a${i}.css`)
  const batchReview = { paths: 12, kib: 120 }
  assert.throws(() => names(paths), { code: 'INVALID_SCOPE' })
  assert.equal(names(paths, batchReview).length, 35)
  assert.throws(() => names(paths.concat(paths, paths), batchReview), { code: 'INVALID_SCOPE' })
  for (const input of [
    { batchReview },
    { native: true, engineering: true, batchReview: { paths: 0, kib: 1 } },
    { native: true, engineering: true, batchReview, textOnly: true },
    { native: true, engineering: true, exploration: {}, batchReview },
  ])
    assert.throws(() => reviewSettings(input), { code: 'INVALID_REVIEW_LIMIT' })
  assert.deepEqual(
    reviewSettings({ engineering: true, exploration: { exclude: [] }, batchReview }),
    batchReview
  )
  const s = stateFixture({
    planning: { batchReview },
    project: { files: paths },
    documents: Object.fromEntries(paths.map((file) => [file, 'x'.repeat(20 * 1024)])),
  })
  const groups = reviewBatches(s)
  assert.equal(required(groups, 'groups').length, 6)
  const input = { reviewedBatches: required(groups, 'groups').map((g) => g.id) }
  verifyReview(s, input)
  s.documents[paths[2]] = 'stale'
  assert.throws(() => verifyReview(s, input), { code: 'REVIEW_REQUIRED' })
  s.documents[paths[2]] = 'x'.repeat(256 * 1024 + 1)
  assert.equal(reviewBatches(s), null)
  s.documents = Object.fromEntries(paths.map((file) => [file, 'x'.repeat(32 * 1024)]))
  assert.equal(reviewBatches(s), null)
})

test('原生工程 35 个文件超过 256 KiB，重启后逐批核对才能原子写入，拒绝漏批和旧内容', async (t) => {
  const files = ['index.mjs', ...Array.from({ length: 34 }, (_, i) => `view${i}.css`)]
  const content = (i: number, value: number) =>
    i ? `/*${i} ${'x'.repeat(8192)}*/\n.view{width:${value}px}\n` : `export const n=${value}`
  let calls = 0
  const agent = {
    agentId: 'author',
    modelId: 'fixture',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run() {
      calls++
      return {
        status: 'succeeded',
        summary: JSON.stringify({
          strategy: 'team',
          deliverable: 'project',
          taskType: 'integration',
          difficulty: 'medium',
          why: '更新多个模块',
          acceptance: ['修复值'],
          steps: [{ slot: 1, duty: 'developer', files, goal: '修复', after: [] }],
        }),
      }
    },
    async runNative({ native }: { native: { workspacePath: string } }) {
      calls++
      for (const [i, f] of files.entries())
        await writeFile(path.join(native.workspacePath, f), content(i, 42))
      return { status: 'succeeded', summary: 'candidate' }
    },
  }
  const { request, input, desktopProject, restart } = await fixture(t, null, { localAgents: [agent] })
  const root = path.join(input.workspacePath, '项目 审核')
  await mkdir(root)
  for (const [i, f] of files.entries()) await writeFile(path.join(root, f), content(i, 0))
  await writeFile(
    path.join(root, 'run.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import {n} from './index.mjs';test('index.mjs',()=>assert.equal(n,42));"
  )
  const { task } = await request(
    tasks,
    {
      ...input,
      workspacePath: root,
      mode: 'smart',
      planning: {
        engineering: true,
        native: true,
        files,
        batchReview: { paths: 12, kib: 80 },
        test: 'run.test.mjs',
      },
      selection: { candidates: ['author'] },
      team: { mode: 'fixed', roles: { author: 'developer' }, size: 1, parallelism: 1, alternates: [] },
      automation: { maxReworks: 2, autoDeliver: false },
      budgets: { maxCalls: 6 },
    },
    201
  )
  const id = task.id,
    route = `${tasks}/${id}`
  const plan = await waitFor(request, route, 'awaiting_approval', 15000)
  const approve = (body: Record<string, unknown>) => desktopProject({ action: 'approval', id, body })
  await approve({
    expectedUpdatedAt: plan.updatedAt,
    idempotencyKey: 'plan',
    decision: 'approve',
    gate: 'plan',
    planVersion: 1,
    planHash: plan.orchestration.planHash,
  })
  const ready = await waitFor(request, route, 'awaiting_merge_approval', 45000)
  const groups = ready.orchestration.reviewBatches
  assert.ok(groups.length >= 4)
  assert.ok(
    groups.every((g: { files: string; bytes: number }) => g.files.length <= 12 && g.bytes <= 80 * 1024)
  )
  assert.equal(
    groups.reduce((n: number, g: { changes: number }) => n + g.changes, 0),
    35
  )
  await restart()
  const ids = groups.map((g: { id: string }) => g.id)
  const command = {
    expectedUpdatedAt: ready.updatedAt,
    idempotencyKey: 'merge',
    decision: 'approve',
    gate: 'merge',
    subjectHash: ready.orchestration.subjectHash,
    reviewedBatches: ids,
  }
  await request(`${route}/approval`, command, 403)
  for (const reviewedBatches of [undefined, ids.slice(1), [...ids].reverse()])
    await assert.rejects(approve({ ...command, reviewedBatches }), /批次/)
  assert.equal(await readFile(path.join(root, files[0]), 'utf8'), content(0, 0))
  await writeFile(path.join(root, files[30]), 'external')
  await assert.rejects(approve(command))
  assert.equal(await readFile(path.join(root, files[0]), 'utf8'), content(0, 0))
  await writeFile(path.join(root, files[30]), content(30, 0))
  await approve(command)
  const final = await waitFor(request, route, 'completed')
  assert.deepEqual(
    final.orchestration.decisions.find((d: { kind: string }) => d.kind === 'batchReview').batches,
    ids
  )
  for (const [i, f] of files.entries())
    assert.equal(await readFile(path.join(root, f), 'utf8'), content(i, 42))
  assert.equal(calls, 2)
})
