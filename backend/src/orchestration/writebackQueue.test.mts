import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RouteRequest, RouteServices } from './routes/services.mjs'
import { createTaskCommands } from './routes/taskCommands.mts'
import { taskFixture } from './sparseFixture.mts'

// Inject a callback at the last permission check, after preparation and
// before the synchronous commit. No scheduling delays or filesystem races.
function fixture(replay = false) {
  const id = 'delivery'
  const task = taskFixture({
    id,
    updatedAt: '2026-01-01',
    orchestration: { status: replay ? 'running' : 'awaiting_merge_approval' },
  })
  const writing = new Set<string>()
  const pending = new Map<string, string>()
  const afterWrite: RouteServices['session']['afterWrite'] = new Map()
  const applied: string[] = []
  const deferred: string[] = []
  const events: string[] = []
  const services = {
    host: {},
    project: {},
    runtime: {},
    team: { engine: { dispatch() {} } },
    session: {
      open() {},
      writing,
      pending,
      afterWrite,
      get: () => task,
      store: {
        hasCommand: () => replay,
        readHeader: () => task,
        defer(_id: string, kind: string) {
          deferred.push(kind)
        },
        commit() {
          events.push('commit')
          return { task, replay }
        },
      },
      update(_id: string, kind: string) {
        applied.push(kind)
      },
      publish() {},
    },
  } as unknown as RouteServices
  const execute = createTaskCommands(services)
  function run(checkAccess: () => void, action = 'approval') {
    const request = {
      actor: 'desktop',
      checkAccess,
      read: () => ({
        expectedUpdatedAt: task.updatedAt,
        idempotencyKey: 'once',
        gate: 'merge',
        decision: 'approve',
      }),
    } as RouteRequest
    return execute(request, id, action)
  }
  function enqueue() {
    assert(writing.has(id))
    afterWrite.set(id, [
      { kind: 'first', step: () => undefined },
      { kind: 'second', step: () => undefined },
    ])
  }
  return { id, run, enqueue, applied, deferred, events, writing, pending, afterWrite }
}

test('writeback queue never reapplies callbacks to a rolled back task', async () => {
  const x = fixture()
  await assert.rejects(
    x.run(() => {
      x.enqueue()
      throw Error('approval revoked')
    }),
    /approval revoked/
  )
  assert.deepEqual(x.applied, [])
  assert.deepEqual(x.deferred, ['first', 'second'])
  assert.equal(x.writing.size, 0)
  assert.equal(x.afterWrite.size, 0)
  assert.equal(x.pending.size, 0)
  await x.run(x.enqueue)
  assert.deepEqual(x.applied, ['first', 'second'])
  assert.equal(x.writing.size, 0)
  assert.equal(x.afterWrite.size, 0)
})

test('writeback queue does not lock a running task for an idempotent replay', async () => {
  const x = fixture(true)
  await x.run(() => assert.equal(x.writing.has(x.id), false))
  assert.deepEqual(x.events, ['commit'])
})

test('writeback queue blocks competing commands that passed an earlier lock check', async () => {
  for (const pending of [false, true]) {
    const x = fixture()
    await assert.rejects(
      x.run(() => {
        if (pending) x.pending.set(x.id, 'manual recovery')
        else x.writing.add(x.id)
      }, 'pause'),
      { code: pending ? 'WRITEBACK_PENDING' : 'ORCHESTRATION_CONFLICT' }
    )
    assert.deepEqual(x.events, [])
    assert.equal(x.writing.has(x.id), !pending)
    assert.equal(x.pending.has(x.id), pending)
  }
})
