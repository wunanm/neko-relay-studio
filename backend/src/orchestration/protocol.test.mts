import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  canTransition,
  transitionSchema,
  validateRequest,
  validGlobalEvent,
  validChannelFrame,
} from '../../../packages/protocol/runtime.mjs'
import { guardedRoutes } from './routes/index.mjs'

test('compiled protocol is current and Zod license ships with desktop notices', async () => {
  const root = new URL('../../../', import.meta.url)
  execFileSync(process.execPath, ['packages/protocol/build.mjs', '--check'], {
    cwd: fileURLToPath(root),
    windowsHide: true,
  })
  const normalized = async (name: string) =>
    (await readFile(new URL(name, root), 'utf8')).trim().replaceAll(/\s+/g, ' ')
  const license = await normalized('frontend/node_modules/zod/LICENSE')
  assert.ok((await normalized('docs/OSS-NOTICES.txt')).includes(license))
})
test('invalid payloads fail before any driver or task storage can run', async () => {
  const command = {
    idempotencyKey: 'abc',
    gate: 'plan',
    decision: 'approve',
    expectedUpdatedAt: 'now',
    planVersion: 1,
    planHash: 'v1',
    extra: { sensitive: true },
  }
  const route = '/api/orchestration/tasks/core-123/approval'
  validateRequest('POST', '/api/orchestration/channels/main/standby', { revision: -1, optionKey: 'stale' })
  assert.throws(() => validateRequest('POST', '/api/orchestration/channels/main/room', { explore: true }), {
    status: 403,
    code: 'INVALID_PROJECT_GRANT',
  })
  assert.throws(
    () =>
      validateRequest('POST', '/api/orchestration/channels/main/room', { explore: {}, libraryIds: ['x'] }),
    { status: 400, code: 'INVALID_CHANNEL' }
  )
  const stored = JSON.stringify(command)
  validateRequest('POST', route, command)
  assert.equal(JSON.stringify(command), stored)
  const run = guardedRoutes(() => assert.fail('Invalid payload reached handler'))
  await assert.rejects(run('POST', route, { ...command, gate: 'anything' }), {
    status: 400,
    code: 'INVALID_APPROVAL',
  })
  await assert.rejects(run('POST', route, {}), { status: 400, code: 'MISSING_IDEMPOTENCY_KEY' })
  await assert.rejects(
    run('POST', '/api/orchestration/channels/main/room', { key: 'x', message: 'm'.repeat(32001) }),
    { status: 400 }
  )
  await assert.rejects(
    run('POST', '/api/orchestration/channels/main/room', { attachments: Array(7).fill({}) }),
    { status: 400 }
  )
  assert.throws(() => validateRequest('POST', '/api/workspace/tree', { workspacePath: 4 }), { status: 400 })
  validateRequest('POST', '/api/orchestration/channels/main/room', {
    key: 'key',
    revision: 1,
    message: '本机留言',
  })
})
test('session streaming only accepts valid snapshots, contiguous chunk coordinates and typed tasks', () => {
  const room = { channel: { id: 'g', revision: 1, kind: 'group', members: [] }, messages: [], receipts: [] }
  assert.equal(validChannelFrame({ snapshot: room }), true)
  assert.equal(validChannelFrame({ resumed: true }), true)
  assert.equal(validChannelFrame({ resumed: true, snapshot: room }), false)
  const frame = { activity: [{ key: 'trial' }], chunk: { key: 'trial', offset: 2, text: 'more' } }
  assert.equal(validChannelFrame(frame), true)
  assert.equal(validChannelFrame({ ...frame, activity: [] }), false)
  assert.equal(validChannelFrame({ ...frame, chunk: { ...frame.chunk, offset: -2 } }), false)
  assert.equal(validChannelFrame({ ...frame, snapshot: null }), false)
  assert.equal(
    validGlobalEvent('orchestration_snapshot', { taskId: 'id', status: 'queued', updatedAt: 'now' }),
    true
  )
  assert.equal(
    validGlobalEvent('orchestration_snapshot', { taskId: 'id', status: 'oops', updatedAt: 'now' }),
    false
  )
  assert.equal(validGlobalEvent('__proto__', {}), false)
})
test('front and back use the same role-independent workflow guard', () => {
  assert.equal(canTransition('awaiting_approval', 'approval'), true)
  assert.equal(canTransition('blocked', 'approval'), false)
  assert.equal(canTransition('cancelled', 'start'), false)
  assert.equal(canTransition('cancelling', 'cancelProgress'), true)
  assert.equal(canTransition('running', 'cancelProgress'), false)
  assert.equal(canTransition('draft', 'pause'), false)
  assert.equal(transitionSchema.safeParse({ status: 'queued', type: 'start' }).success, true)
  assert.equal(transitionSchema.safeParse({ status: 'running', type: 'start' }).success, false)
})
