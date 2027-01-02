import { taskFixture, stateFixture } from './sparseFixture.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { collaborationRecords, consultationContext, beginConsultation } from './consultation.mts'
import { memberRegistry } from './drivers/memberRegistry.mts'
import { installLedger, readLedger, recordUsage, taskCommitment } from './ledger.mts'
import { executionProgress } from './executionProgress.mts'
import { installBudgets, changeLimits, dailyUsage } from './dailyBudget.mts'
import { readFileSync, readdirSync } from 'node:fs'

test('consultation / bounded, versioned, no tools or detached conversation by default', () => {
  const records = collaborationRecords(
    stateFixture({
      invocations: Array.from({ length: 11 }, (_, i) => ({
        agentId: 'agent',
        kind: 'execution',
        status: 'succeeded',
        nodeId: `n${i}`,
        publicSummary: 'ok',
        terminal: ['private'],
      })),
    })
  )
  assert.equal(records.length, 8)
  assert.match(records[0][2], /^n3/)
  assert.ok(!JSON.stringify(records).includes('private'))
  const task = taskFixture({ updatedAt: 'new', command: 'a'.repeat(8000), collaborationRecords: records })
  assert.deepEqual(consultationContext(task, {}), [])
  assert.throws(() => consultationContext(task, { context: true, contextAt: 'old' }), { status: 409 })
  assert.deepEqual(consultationContext(task, { context: true }), [task.command.slice(0, 6000), ...records])
  const legacy = taskFixture({ command: 'goal', team: { events: [{ model: 'old', note: 'private' }] } })
  assert.deepEqual(consultationContext(legacy, { context: true }), ['goal'])
})
test('consultation / one receipt survives missing usage and counts towards same-task daily cap', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE core_tasks(id TEXT PRIMARY KEY);INSERT INTO core_tasks VALUES('foo')")
  installLedger(db)
  installBudgets(db)
  changeLimits(db, { version: 0, day: { calls: 2 }, members: {} }, [])
  const begin = (request: string) => beginConsultation(db, 'foo', 'gpt-test', request, { bytes: 20 })
  const settle = begin('a')
  assert.throws(() => begin('a'), { status: 409 })
  settle({ input: 20, output: 2 })
  settle({ input: 100, output: 200 })
  begin('b')(undefined)
  assert.throws(() => begin('c'), { status: 409 })
  assert.deepEqual(
    readLedger(db, 'foo').map((e) => [e.agentId, e.kind, e.inputTokens, e.phase]),
    [
      ['codex', 'consultation', 20, 'usage_recorded'],
      ['codex', 'consultation', null, 'pending_usage'],
    ]
  )
  assert.equal(
    dailyUsage(db, new Date().toISOString(), taskFixture({ id: 'foo', orchestration: { invocations: [] } }))
      .day.calls,
    2
  )
})
test('linked consultations stay on the daily ledger without reducing task funds or changing card totals', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec("CREATE TABLE core_tasks(id TEXT PRIMARY KEY);INSERT INTO core_tasks VALUES('foo')")
  installLedger(db)
  installBudgets(db)
  const task = taskFixture({
    id: 'foo',
    updatedAt: new Date().toISOString(),
    orchestration: {
      status: 'running',
      policy: { budgets: { maxCost: { amount: 1, currency: 'CNY' } } },
      invocations: [
        {
          id: 'first',
          kind: 'execution',
          agentId: 'test',
          modelId: 'model',
          providerId: 'test',
          providerCallStartedAt: new Date().toISOString(),
          status: 'succeeded',
          providerCallState: 'executed',
          billedMicros: 400000,
          usage: { input: 3, output: 1 },
          settlements: [{ reference: 'test' }],
        },
      ],
    },
  })
  recordUsage(db, task)
  const before = executionProgress(task, readLedger(db, task.id)).cost
  const begin = (id: string) => beginConsultation(db, task.id, 'gpt-test', id, { bytes: 20 })
  begin('billed')({ input: 20, output: 2 }, false, 700000)
  begin('unknown')({ input: 10, output: 3 })
  begin('missing')(undefined)
  const ledger = readLedger(db, task.id)
  assert.equal(ledger.length, 4)
  assert.deepEqual(dailyUsage(db, task.updatedAt, task).day, { calls: 4, micros: 1100000, unknown: 2 })
  db.exec('BEGIN IMMEDIATE')
  const committed = taskCommitment(db, task)
  db.exec('ROLLBACK')
  assert.equal(before?.billed, 0.4)
  assert.deepEqual(
    { committed, card: executionProgress(task, ledger).cost },
    { committed: 400000, card: before }
  )
})
test('registry / unsupported routes are not offered as consultants', () => {
  const [a, b, c] = memberRegistry([
    { agentId: 'codex', health: { status: 'checking' } },
    { agentId: 'api-a' },
    { agentId: 'unknown' },
  ])
  assert.equal(a.dispatchable, false)
  assert.equal(b.chatDriver, 'desktop')
  assert.equal(c.chatDriver, null)
})
test('architecture / core modules no longer import legacy execution', () => {
  for (const f of readdirSync(new URL('./', import.meta.url)).filter(
    (p) => p.endsWith('.mts') && !p.endsWith('.test.mts')
  ))
    assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /orcaEngine\.m[jt]s/, f)
})
