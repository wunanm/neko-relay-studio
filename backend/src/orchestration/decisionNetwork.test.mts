import { taskFixture } from './sparseFixture.mts'
import { required } from '../required.mts'
import type { StepSpec } from '../contracts.mjs'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { installExperience } from './experience.mts'
import { assignFixture as assignPlan } from './assignmentFixture.mts'
import { installDecisionNetwork, trainDecision } from '../../scripts/experiments/decisionNetwork.mts'

test('历史任务转为本机样本只失效关联成员的缓存', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT NOT NULL)')
  const net = installDecisionNetwork(db)
  const task = createHash('sha256').update(JSON.stringify('same')).digest('hex')
  for (const key of ['a', 'b', 'c']) {
    db.prepare("INSERT INTO core_networks VALUES (?,'stamp','{}')").run(key)
    db.prepare("INSERT INTO core_network_priors VALUES (?,?,'{}','{}')").run(
      key,
      key === 'c' ? 'different' : task
    )
  }
  net.index(taskFixture({ id: 'same', orchestration: { status: 'running' } }), [], 0, false)
  for (const table of ['core_networks', 'core_network_priors'])
    assert.deepEqual(
      db
        .prepare(`SELECT owner FROM ${table}`)
        .all()
        .map((r) => r.owner),
      ['c']
    )
})

const planFor = (file: string) => ({
  taskType: 'feature_development',
  strategy: 'single',
  nodes: [{ role: 'developer', id: 'job', difficulty: 'medium', capabilities: ['text'], writeScope: [file] }],
})

test('同分成员根据本机训练的网络选择不同文件类型，实测与模拟、版本、授权和重置独立', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT NOT NULL)')
  let learning = installExperience(db, false, { strategy: 'offline', install: installDecisionNetwork })
  const settings = (action: string) =>
    learning.change({ action, confirmed: true, expectedRevision: learning.report().revision })
  const agent = (agentId: string, origin = 'simulation', configVersion = 1) => ({
    agentId,
    origin,
    configVersion,
    modelId: agentId,
    capabilities: { tags: ['text'] },
    health: { status: 'available' },
    async run() {
      return { status: 'succeeded' }
    },
  })
  const choose = (
    file: string,
    origin = 'simulation',
    configVersion = 1,
    preferred: string[] = [],
    candidates = ['a', 'b']
  ) => {
    const pool = ['a', 'b'].map((id) => {
      const a = agent(id, origin, configVersion)
      return {
        ...a,
        experienceFor: (node: StepSpec, plan: { taskType?: string }) => learning.lookup(a, node, plan),
      }
    })
    return assignPlan(
      planFor(file),
      { selection: { preferred, candidates }, planVersion: 0, policy: { preference: 'balanced' } },
      pool
    ).decisions[0]
  }
  function exercise(i: number, name: string) {
    const id = name + i,
      at = new Date(1700000000000 + i * 1000).toISOString()
    const file = `private-${i}${i % 2 ? '.js' : '.html'}`
    const passed = name === 'a' ? !!(i % 2) : !(i % 2)
    const status = passed ? 'passed' : 'failed'
    const task = taskFixture({
      id,
      createdAt: at,
      updatedAt: at,
      orchestration: {
        status: passed ? 'completed' : 'failed',
        planVersion: 1,
        plan: planFor(file),
        subjectHash: 'ok',
        policy: { preference: 'balanced' },
        invocations: [
          { ...agent(name), nodeId: 'job', attemptId: id, status: 'succeeded', startedAt: at, endedAt: at },
        ],
        nodeStates: { job: { currentAttemptId: id, status: 'succeeded' } },
        evidence: [
          {
            id,
            source: 'engine',
            kind: 'automated_test',
            gateId: 'node_test',
            validity: 'valid',
            planVersion: 1,
            subject: { treeHash: 'ok' },
            status,
          },
        ],
        attempts: [
          {
            id,
            agentId: name,
            nodeId: 'job',
            planVersion: 1,
            learningGeneration: learning.stamp(),
            observations: [{ file, status, planVersion: 1, evidenceId: id }],
          },
        ],
      },
    })
    db.prepare('INSERT OR REPLACE INTO core_tasks VALUES (?,?)').run(id, JSON.stringify(task))
    learning.index(task)
  }
  for (let i = 0; i < 22; i++) for (const id of ['a', 'b']) exercise(i, id)
  assert.equal(choose('unseen.html').agentId, 'a')
  assert.equal(learning.report().networks[0].status, 'collecting')
  for (let i = 22; i < 24; i++) for (const id of ['a', 'b']) exercise(i, id)
  exercise(23, 'a')
  const stats = learning.report().networks
  assert.equal(stats.length, 2)
  for (const n of stats) {
    assert.equal(n.status, 'active')
    assert.deepEqual([n.tasks, n.training, n.testing], [24, 18, 6])
    assert.ok(n.loss < n.baseline && n.blended < n.baseline)
  }
  const weights = db.prepare('SELECT model FROM core_networks ORDER BY owner').all()
  assert.doesNotMatch(JSON.stringify(weights), /private-/)
  assert.ok(JSON.parse(String(weights[0].model)).payload.net.weights.length > 1)
  learning = installExperience(db, false, { strategy: 'offline', install: installDecisionNetwork })
  const html = choose('unseen.html')
  assert.equal(html.agentId, 'b')
  assert.ok(required(html.candidates[0].network?.probability, 'network probability') > 0.75)
  assert.equal(choose('unseen.js').agentId, 'a')
  assert.equal(choose('unknown.py').candidates[0].network, undefined)
  assert.equal(choose('demo.html', 'measured').candidates[0].network, undefined)
  assert.equal(choose('demo.html', 'simulation', 2).candidates[0].network, undefined)
  assert.equal(choose('demo.html', 'simulation', 1, ['a']).agentId, 'a')
  assert.equal(choose('demo.html', 'simulation', 1, [], ['a']).agentId, 'a')
  settings('disable')
  assert.equal(choose('unseen.html').candidates[0].network, undefined)
  exercise(24, 'b')
  settings('enable')
  settings('rebuild')
  assert.deepEqual(db.prepare('SELECT model FROM core_networks ORDER BY owner').all(), weights)
  settings('reset')
  settings('rebuild')
  assert.deepEqual(learning.report().networks, [])
  assert.equal(required(db.prepare('SELECT count(*) AS n FROM core_networks').get(), 'get').n, 0)
})

test('按任务划分留出集，后续数据反转时停用，单一结果不会启用', () => {
  const rows = Array.from({ length: 24 }, (_, i) => [
    {
      features: ['developer', 'frontend', 'fix', 'low', i % 2 ? 'web' : 'script'],
      target: i % 2,
      reworks: 0,
    },
  ])
  const good = trainDecision(rows)
  const drift = trainDecision(
    rows.map(([item], i) => [{ ...item, target: i < 18 ? item.target : 1 - item.target }])
  )
  assert.equal(good.stats.status, 'active')
  assert.equal(drift.stats.status, 'shadow')
  assert.deepEqual(good.net, drift.net)
  assert.equal(trainDecision(rows.map(([item]) => [{ ...item, target: 1 }])).stats.status, 'oneClass')
  console.log('Synthetic holdout', good.stats, 'reversed', drift.stats)
})

test('留出目标不参与预训练，训练和验证目标重复时仅观察', () => {
  const rows = Array.from({ length: 24 }, (_, i) => [
    {
      goal: `g${i}`,
      features: ['dev', 'web', 'fix', 'low', i % 2 ? 'web' : 'script'],
      target: i % 2,
      reworks: 0,
    },
  ])
  const stats = trainDecision(rows, [{ goal: 'g21', rows: rows[21], personal: false }]).stats
  assert.equal(stats.pretrained, undefined)
  assert.equal(stats.status, 'active')
  rows[0][0].goal = 'g21'
  assert.equal(trainDecision(rows).stats.status, 'shadow')
})

test('后台训练独立落库，重置清空派生权重', async (t) => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT NOT NULL)')
  const network = installDecisionNetwork(db, true)
  t.after(async () => {
    await network.close()
    db.close()
  })
  const group = {
    providerId: '',
    modelVersion: '',
    agentId: 'a',
    modelId: 'a',
    configVersion: 1,
    origin: 'simulation',
    role: 'developer',
    duty: 'developer',
    taskType: 'fix',
    difficulty: 'medium',
  }
  for (let i = 0; i < 24; i++) {
    const id = `t${i}`
    db.prepare("INSERT INTO core_tasks VALUES (?, '{}')").run(id)
    network.index(
      taskFixture({
        id,
        command: `任务${i}`,
        orchestration: { status: 'completed', planVersion: 1, attempts: [] },
      }),
      [
        {
          group,
          agentId: group.agentId,
          taskId: id,
          attemptId: id,
          source: 'test',
          evidenceId: id,
          rework: false,
          elapsedMs: null,
          tokens: null,
          billedMicros: null,
          permissionHash: undefined,
          repairRound: 0,
          error: undefined,
          nodeId: 'one',
          at: new Date(1700000000000 + i).toISOString(),
          planVersion: 1,
          outcome: i % 2 ? 'passed' : 'failed',
          fileTypes: [i % 2 ? 'js' : 'html'],
        },
      ],
      0,
      false
    )
  }
  const get = () => db.prepare('SELECT model FROM core_networks').get()
  assert.equal(get(), undefined)
  for (let i = 0; !get() && i < 300; i++) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(JSON.parse(String(required(get(), 'get').model)).payload.stats.status, 'active')
  network.clear(true)
  assert.equal(get(), undefined)
})
