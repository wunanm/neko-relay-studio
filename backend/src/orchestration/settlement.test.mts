import { stateFixture } from './sparseFixture.mjs'
import { required } from '../required.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture, tasks, waitFor } from './fixture.mjs'
import { ageHolds, committedMicros } from './settlement.mjs'
import { transition } from './workflow.mjs'

async function billable(t: import('node:test').TestContext, invoke: unknown) {
  const connection = { connectionId: 'demo', accountKey: 'test', configVersion: 1 }
  const allowedKinds = ['unknown_quota']
  const { request, input, restart } = await fixture(t, {
    accounts: [{ ...connection, providerId: 'bailian' }],
    allowedKinds,
    direct: { modelId: 'demo', invoke },
    verifyGrant: () => ({ authorized: true }),
  })
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'single',
      singleAgent: 'dsh',
      budgets: { maxCalls: 3, maxCost: { amount: 0.05, currency: 'CNY' } },
      unknownResources: { grantsAllowed: true, allowedKinds },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const act = (cur: { updatedAt: string }, action: string, fields = {}, status = 200) =>
    request(
      `${route}/${action}`,
      {
        expectedUpdatedAt: cur.updatedAt,
        idempotencyKey: action + cur.updatedAt,
        ...fields,
      },
      status
    )
  const grant = await act(task, 'grants', {
    providerId: 'bailian',
    kind: 'unknown_quota',
    connection,
    resourceKeys: ['demo'],
    limits: { maxCalls: 3, maxWallMs: 60000 },
    reason: '测试',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  })
  await act(grant.task, 'approval', {
    gate: 'plan',
    decision: 'approve',
    planVersion: 1,
    planHash: task.orchestration.planHash,
  })
  return {
    wait: (status: string) => waitFor(request, route, status),
    act,
    restart,
    ledger: async () => (await request(`${route}/ledger`)).ledger,
  }
}

test('百炼用量与实扣分开，重启后人工凭据幂等，冲突拒绝，更正保留原始记录', async (t) => {
  const { wait, act, restart, ledger } = await billable(
    t,
    async ({ onRequestId }: { onRequestId: (arg1: string) => void }) => {
      onRequestId('req-1')
      return { rawResponse: '完成', receipt: 'res-1', usage: { input: 100, output: 2 } }
    }
  )
  const first = await wait('awaiting_merge_approval')
  const [entry] = await ledger()
  assert.equal(entry.phase, 'pending_bill')
  assert.equal(entry.estimatedCny, 0.000216)
  assert.equal(entry.billedCny, null)
  assert.equal(entry.requestId, 'req-1')
  const record = {
    invocationId: entry.invocationId,
    confirmed: true,
    outcome: 'executed',
    reference: 'bill.123',
    billedCny: '0.0021',
  }
  await act(first, 'reconcile', { ...record, outcome: 'not_executed', billedCny: undefined }, 409)
  const result = await act(first, 'reconcile', record)
  await restart()
  assert.deepEqual(await act(first, 'reconcile', record), result)
  await act(result.task, 'reconcile', { ...record, billedCny: '0.05' }, 409)
  const { task } = await act(result.task, 'reconcile', {
    ...record,
    reference: 'bill.124',
    billedCny: '0.045',
    adjustment: true,
  })
  const [after] = await ledger()
  assert.equal(after.phase, 'reconciled')
  assert.equal(after.billedCny, 0.045)
  assert.equal(after.settlements.length, 2)
  assert.equal(committedMicros(task.orchestration.invocations[0]), 45000)
  assert.equal(task.orchestration.reservations.at(-1).actualAmount, 0.0021)
  assert.equal(task.orchestration.reservations.at(-1).adjustments[0].amount, 0.045)
})

test('无结果时保留占用，逐笔确认未执行后等待明确续跑，原调用不再计费', async (t) => {
  let n = 0
  const { wait, act, restart, ledger } = await billable(
    t,
    async ({ onRequestId }: { onRequestId: (arg1: string) => void }) => {
      if (++n === 1) {
        onRequestId('bill-check')
        throw Error('disconnected')
      }
      return { rawResponse: '完成', receipt: 'next', usage: { input: 120, output: 7 }, billedMicros: 130 }
    }
  )
  await wait('blocked')
  await restart()
  const first = await wait('blocked')
  const [call] = first.orchestration.invocations
  assert.equal(call.requestId, 'bill-check')
  const hold = structuredClone(first.orchestration)
  assert.ok(ageHolds(hold, '2099-01-01T00:00:00.000Z'))
  assert.ok(hold.reservations.every((r: { status: string }) => r.status === 'unresolved'))
  assert.ok(committedMicros(call) > 0)
  const body = { invocationId: call.id, outcome: 'not_executed', reference: 'provider-ref-2' }
  await act(first, 'reconcile', body, 400)
  const { task: ready } = await act(first, 'reconcile', { ...body, confirmed: true })
  assert.equal(ready.orchestration.status, 'blocked')
  assert.equal(ready.orchestration.blockedReason, 'RECEIPT_CONFIRMED')
  assert.equal(n, 1)
  assert.ok(ready.orchestration.reservations.every((r: { status: string }) => r.status === 'released'))
  await act(ready, 'recover', { decision: 'retry' })
  await wait('awaiting_merge_approval')
  assert.equal(n, 2)
  const rows = await ledger()
  assert.equal(rows[0].phase, 'released')
  assert.equal(rows[1].billedCny, 0.00013)
})

test('取消确认后费用仍待结算，迟到供应商回执只核销一次，不复活任务', async (t) => {
  const receipts: unknown[] = []
  const { wait, act, ledger } = await billable(t, async ({ onFinalReceipt }: { onFinalReceipt: unknown }) => {
    receipts.push(onFinalReceipt)
    throw Error('lost')
  })
  const blocked = await wait('blocked')
  const { task: stopping } = await act(blocked, 'cancel')
  const id = blocked.orchestration.invocations[0].id
  const { task: stopped } = await act(stopping, 'recover', {
    confirmedStopped: true,
    decision: 'stop',
    invocationIds: [id],
  })
  assert.equal(stopped.orchestration.executionLeases[0].status, 'released')
  assert.equal(stopped.orchestration.reservations.at(-1).status, 'pending_settlement')
  const evidence = {
    outcome: 'executed',
    reference: 'final-charge',
    usage: { input: 21, output: 5 },
    billedCny: '0.04',
  }
  assert.equal(receipts.length, 1)
  const [late] = receipts
  assert(typeof late === 'function')
  late(evidence)
  late(evidence)
  const { orchestration: s } = await wait('cancelled')
  assert.equal(s.events.filter((e: { kind: string }) => e.kind === 'providerReceipt').length, 1)
  assert.equal(s.invocations.length, 1)
  assert.equal(s.documents, undefined)
  assert.ok(s.reservations.every((r: { status: string }) => r.status === 'settled'))
  assert.ok(s.reservations.at(-1).overage > 0)
  assert.equal((await ledger())[0].settlements[0].source, 'provider')
})

test('只预留未启动的调用在取消时立即释放', () => {
  const state = stateFixture({
    status: 'running',
    invocations: [{ id: 'i', attemptId: 'a', status: 'pending' }],
    reservations: [{ invocationId: 'i', status: 'held' }],
    executionLeases: [{ invocationId: 'i', status: 'held' }],
  })
  const next = transition(state, { type: 'cancel' }, { now: '2026-12-16T00:00:00Z' })
  assert.equal(required(next, 'next').status, 'cancelled')
  assert.ok(
    [...required(next, 'next').reservations, ...required(next, 'next').executionLeases].every(
      (h) => h.status === 'released'
    )
  )
})
