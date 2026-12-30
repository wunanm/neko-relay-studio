import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { desktopInvoke, executionRequest } from '../../../packages/protocol/index.mts'
import { fixture, tasks, waitFor } from './fixture.mts'

const entry = 'shipping.ts'
const before = "import { target } from './other/rates.ts'\nexport const fee = 4 + target\n"
const after = before.replace('4 +', '8 +')

test('type preview / desktop rechecks a bound frozen draft only, with no changes to task or approval', async (t) => {
  let calls = 0
  const member = {
    agentId: 'codex',
    modelId: 'demo',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run() {
      throw Error('unexpected call')
    },
    async runNative({ native }: { native: { workspacePath: string; onThread: (thread: string) => void } }) {
      calls++
      native.onThread('isolated')
      await writeFile(path.join(native.workspacePath, entry), after)
      return { status: 'succeeded', summary: '已更新' }
    },
  }
  const { desktopProject, request, input } = await fixture(t, null, { localAgents: [member] })
  const workspacePath = path.join(input.workspacePath, 'shipping')
  await mkdir(path.join(workspacePath, 'other'), { recursive: true })
  const rates = path.join(workspacePath, 'other/rates.ts')
  await writeFile(rates, "export const target=2 // private-77\nthrow Error('never run')\n")
  await writeFile(path.join(workspacePath, entry), before)
  const index = 'orchestration/channels'
  const { people } = await request(index)
  const [{ id, defaultKey: key }] = people
  const { channel } = await request(index, {
    kind: 'direct',
    members: [{ id, key }],
    title: '运费',
    action: 'create',
  })
  const { channel: bound } = await request(`${index}/${channel.id}/preferences`, {
    action: 'project',
    path: workspacePath,
  })
  const body = executionRequest({
    idempotencyKey: randomUUID(),
    workspacePath,
    channelId: channel.id,
    channelRevision: channel.revision,
    command: '修改 shipping.ts 将运费调整为 8',
    candidates: ['codex'],
    native: true,
    images: [],
    conversation: { binding: bound.preferences.project.id, history: [], attachments: [] },
  })
  const { task } = await desktopProject({ action: 'launch', body })
  const route = `${tasks}/${task.id}`
  const ready = await waitFor(request, route, 'awaiting_merge_approval', 30000)
  const state = ready.orchestration
  const card = await request(`${route}/progress`)
  assert(
    card.targeted.some((c: { kind: string; status: string }) => c.kind === 'type' && c.status === 'partial')
  )
  const fields = {
    expectedUpdatedAt: ready.updatedAt,
    subjectHash: state.subjectHash,
    planVersion: state.planVersion,
    planHash: state.planHash,
    reviewedProjectTypes: true,
  }
  const args = { action: 'typePreview', id: task.id, body: fields }
  const invoke = (input: object) =>
    desktopInvoke('project', input, (parsed) => desktopProject(parsed as typeof args))
  await assert.rejects(invoke({ ...args, body: { ...fields, files: [entry] } }))
  await assert.rejects(invoke({ ...args, body: { ...fields, reviewedProjectTypes: false } }))
  for (const patch of [
    { subjectHash: '0'.repeat(64) },
    { expectedUpdatedAt: 'old' },
    { planVersion: 5 },
    { planHash: '0'.repeat(64) },
  ])
    await assert.rejects(desktopProject({ ...args, body: { ...fields, ...patch } }), {
      code: 'ORCHESTRATION_CONFLICT',
    })
  await assert.rejects(desktopProject({ ...args, body: { ...fields, reviewedProjectTypes: false } }), {
    code: 'PROJECT_TYPES_APPROVAL',
  })
  await writeFile(rates, "export const target = 'live' as const\n")
  const [receipt, concurrent] = await Promise.all([invoke(args), invoke(args)])
  assert(receipt && typeof receipt === 'object' && 'status' in receipt && 'files' in receipt)
  assert.equal(receipt.status, 'passed')
  assert.deepEqual(concurrent, receipt, 'concurrent confirmations must share the exact same inspection')
  const fresh = await invoke(args)
  assert(fresh && typeof fresh === 'object' && 'checkedAt' in fresh && 'checkedAt' in receipt)
  assert.notEqual(fresh.checkedAt, receipt.checkedAt, 'a completed inspection must never be reused')
  const deadline = AbortSignal.timeout.bind(AbortSignal)
  const mock = t.mock.method(AbortSignal, 'timeout', (ms: number) =>
    ms === 120000 ? AbortSignal.abort(new DOMException('expired', 'TimeoutError')) : deadline(ms)
  )
  try {
    const expired = await invoke(args)
    assert(expired && typeof expired === 'object' && 'status' in expired && 'detail' in expired)
    assert.equal(expired.status, 'unavailable')
    assert.match(String(expired.detail), /超时/)
  } finally {
    mock.mock.restore()
  }
  assert.deepEqual(receipt.files, [entry])
  assert.doesNotMatch(JSON.stringify(receipt), /private-77|rates\.ts|export const|never run/)
  await assert.rejects(desktopInvoke('project', args, () => ({ ...receipt, source: before })))
  assert.equal(calls, 1)
  assert.deepEqual((await request(route)).task, ready)
  assert.deepEqual(await request(`${route}/progress`), card)
  assert.equal(await readFile(path.join(workspacePath, entry), 'utf8'), before)
})
