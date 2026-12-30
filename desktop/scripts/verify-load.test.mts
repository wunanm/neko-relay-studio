import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fixture, tasks, waitFor } from '../../backend/src/orchestration/fixture.mts'
import { executionRequest, validChannelFrame } from '../../packages/protocol/index.mts'
import {
  foregroundFrames,
  history,
  loadFixture,
  mockPatch,
  percentiles,
  streamPieces,
  studioWindow,
} from './verify-load.mts'

test('only the workload uses a shown desktop window and normal rendering switches', () => {
  const front = studioWindow(true)
  assert.equal(front.windowsHide, false)
  assert.notEqual(front.visibility, 'hidden')
  assert.deepEqual(front.switches, [])
  const studio = studioWindow(false)
  assert.equal(studio.windowsHide, true)
  assert.equal(studio.visibility, 'hidden')
  assert(studio.switches.includes('--disable-background-timer-throttling'))
})

test('a throttled or interrupted workload cannot be counted as foreground input latency', () => {
  const frames = Array.from({ length: 60 }, () => 16)
  const sample = { foreground: true, frames, elapsed: 975 }
  assert.equal(foregroundFrames(sample).count, frames.length)
  assert.throws(() => foregroundFrames({ ...sample, foreground: false }), /foreground/)
  for (const [count, elapsed] of [
    [11, 11701],
    [9, 9951],
    [10, 10052],
  ]) {
    const frames = Array.from({ length: count }, () => 1006.5)
    assert.throws(() => foregroundFrames({ foreground: true, frames, elapsed }), /foreground/)
  }
  assert.throws(() => foregroundFrames({ ...sample, elapsed: NaN }), /foreground/)
  assert.throws(() => foregroundFrames({ ...sample, frames: [] }))
})

test('load fixture reaches review with the actual large patch and complete file browser tree', async (t) => {
  let calls = 0
  const { desktopProject, request, input } = await fixture(t, null, {
    localAgents: [
      {
        agentId: 'codex',
        modelId: 'demo',
        health: { status: 'available' },
        capabilities: { tags: ['text'] },
        async run() {
          ++calls
          return { status: 'succeeded', summary: mockPatch }
        },
      },
    ],
  })
  const root = path.join(input.workspacePath, 'freight')
  await mkdir(root)
  const { before, after, files, path: target, source } = await loadFixture(root)
  assert(before.length + after.length > 12000)
  assert(before.trim().split('\n').length * 2 > 600)
  const index = 'orchestration/channels'
  const { people } = await request(index)
  const [{ id, defaultKey: key }] = people
  const { channel } = await request(index, {
    kind: 'direct',
    members: [{ id, key }],
    title: '运费',
    action: 'create',
  })
  const room = `${index}/${channel.id}`
  const { channel: group } = await request(`${room}/preferences`, { action: 'project', path: root })
  const binding = group.preferences.project.id
  const { task } = await desktopProject({
    action: 'launch',
    body: {
      ...executionRequest({
        idempotencyKey: randomUUID(),
        workspacePath: root,
        channelId: channel.id,
        channelRevision: group.revision,
        command: '修改 shipping.mjs 将运费调整为 8',
        candidates: ['codex'],
        native: false,
        images: [],
        conversation: { binding, history: [], attachments: [] },
      }),
    },
  })
  const pending = await waitFor(request, `${tasks}/${task.id}`, 'awaiting_merge_approval', 60000)
  assert.equal(pending.orchestration.documents['shipping.mjs'].trim(), after.trim())
  assert.equal(pending.orchestration.project.source['shipping.mjs'].trim(), before.trim())
  assert.equal(await readFile(path.join(root, 'shipping.mjs'), 'utf8'), before)
  const listing = await request(`${room}/files`, { taskId: task.id })
  assert.equal(listing.truncated, false)
  assert.equal(listing.files.length, files)
  assert(listing.files.includes(target))
  assert.equal((await request(`${room}/files`, { taskId: task.id, path: target })).content, source)
  assert.equal(calls, 1)
})

test('load sample rejects missing or invalid latency measurements', () => {
  assert.throws(() => percentiles([]))
  assert.throws(() => percentiles([1, NaN]))
  assert.throws(() => percentiles([-1]))
  assert.deepEqual(percentiles([20, ...Array.from({ length: 19 }, (_, i) => i + 1)]), {
    count: 20,
    p50: 10,
    p95: 19,
    max: 20,
  })
})

test('load history and high-rate deltas fit the runtime channel protocol', () => {
  const messages = history()
  assert.equal(new Set(messages.map((m) => m.id)).size, messages.length)
  assert(messages.length > 120)
  assert(validChannelFrame({ activity: [], messages }))
  let offset = 0
  for (const text of streamPieces(0)) {
    assert(validChannelFrame({ activity: [{ key: 'load' }], chunk: { key: 'load', offset, text } }))
    offset += text.length
  }
  assert(offset >= 8000 && offset <= 16000)
})
