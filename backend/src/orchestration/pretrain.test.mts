import { taskFixture } from './sparseFixture.mts'
import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pretrain } from '../../scripts/pretrain-history.mts'
import { installExperience } from './experience.mts'
import { installDecisionNetwork, trainDecision } from '../../scripts/experiments/decisionNetwork.mts'

function task(id: string, origin = 'measured', generation = 1) {
  const file = 'private-path.ts',
    at = '2026-01-01T00:00:00Z'
  return {
    id,
    command: 'private-command',
    title: 'private-title',
    updatedAt: at,
    orchestration: {
      status: 'completed',
      planVersion: 1,
      subjectHash: 'tree',
      planning: { files: [file] },
      policy: { preference: 'balanced' },
      plan: {
        taskType: 'bug_fix',
        nodes: [{ id: 'job', role: 'developer', difficulty: 'medium', writeScope: [file] }],
      },
      attempts: [
        {
          nodeId: 'job',
          agentId: 'dev',
          id,
          planVersion: 1,
          learningGeneration: generation,
          observations: [{ file, evidenceId: id, planVersion: 1, status: 'passed' }],
        },
      ],
      nodeStates: { job: { currentAttemptId: id, status: 'succeeded' } },
      evidence: [
        {
          id,
          kind: 'automated_test',
          source: 'engine',
          validity: 'valid',
          status: 'passed',
          planVersion: 1,
          subject: { treeHash: 'tree' },
        },
      ],
      invocations: [
        {
          agentId: 'dev',
          attemptId: id,
          nodeId: 'job',
          origin,
          status: 'succeeded',
          startedAt: at,
          endedAt: at,
        },
      ],
    },
  }
}

test('历史预训练只带走已归因的特征，重跑共享权重，重算和重置互相独立', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'neko-prior-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'source.sqlite'),
    profile = path.join(root, 'profile')
  const old = new DatabaseSync(source)
  old.exec(`CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT);
    CREATE TABLE core_learning(id INTEGER,enabled INTEGER,generation INTEGER);
    INSERT INTO core_learning VALUES(1,1,1)`)
  const missing = task('missing'),
    pending = task('pending'),
    mixed = task('mixed')
  missing.orchestration.evidence = []
  pending.orchestration.status = 'awaiting_approval'
  mixed.orchestration.invocations.push({ ...mixed.orchestration.invocations[0], origin: 'simulation' })
  for (const row of [
    task('private-id'),
    task('retry'),
    missing,
    pending,
    mixed,
    task('old', 'measured', 0),
    task('sim', 'simulation'),
  ]) {
    old.prepare('INSERT INTO core_tasks VALUES(?,?)').run(row.id, JSON.stringify(row))
  }
  old.close()
  const original = readFileSync(source)
  const { counts, networks } = pretrain(profile, [source, source])
  assert.deepEqual(readFileSync(source), original)
  assert.deepEqual(counts, { unique: 7, duplicates: 7, personal: 2, engineering: 0, goals: 1 })
  assert.equal(networks.length, 1)
  assert.deepEqual([networks[0].status, networks[0].tasks, networks[0].pretrained], ['collecting', 0, 2])
  assert.throws(() => pretrain(profile, [source]), /new profile/)
  const file = path.join(profile, 'data', 'orchestration.sqlite')
  assert.equal(readFileSync(file).includes('private-'), false)
  const db = new DatabaseSync(file)
  try {
    const learned = installExperience(db, false, { strategy: 'offline', install: installDecisionNetwork })
    const change = (action: string) =>
      learned.change({ action, expectedRevision: learned.report().revision, confirmed: true })
    const weights = () => db.prepare('SELECT model FROM core_networks').get()?.model
    const trained = weights()
    assert.ok(JSON.parse(String(trained)).payload.net.bias > 0)
    assert.deepEqual(learned.report().networks, networks)
    assert.deepEqual(learned.report().profiles, [])
    assert.equal(change('disable').enabled, false)
    change('enable')
    change('rebuild')
    assert.equal(weights(), trained)
    const overlap = task('retry', 'measured', 0)
    db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(overlap.id, JSON.stringify(overlap))
    learned.index(taskFixture(overlap))
    assert.equal(learned.report().networks[0].pretrained, 1)
    change('reset')
    assert.deepEqual(change('rebuild').networks, [])
    assert.equal(weights(), undefined)
    assert.equal(required(db.prepare('SELECT COUNT(*) AS n FROM core_network_priors').get(), 'get').n, 0)
  } finally {
    db.close()
  }
})

test('预训练权重用于后续训练，留出任务不改变权重，旧样本不能补足验证门槛', () => {
  const rows = Array.from({ length: 24 }, (_, i) => [
    {
      features: ['developer', 'frontend', 'fix', 'low', i % 2 ? 'web' : 'script'],
      target: i % 2,
      reworks: 0,
    },
  ])
  const priors = [
    { goal: 'a', rows: rows[0], personal: true },
    { goal: 'b', rows: rows[1], personal: false },
  ]
  const warmed = trainDecision(rows, priors)
  assert.notDeepEqual(warmed.net, trainDecision(rows).net)
  assert.equal(warmed.stats.status, 'active')
  assert.equal(trainDecision(rows.slice(0, 23), priors).stats.status, 'collecting')
  const reversed = trainDecision(
    rows.map(([r], i) => [{ ...r, target: i < 18 ? r.target : 1 - r.target }]),
    priors
  )
  assert.deepEqual(warmed.net, reversed.net)
  assert.equal(reversed.stats.status, 'shadow')
})
