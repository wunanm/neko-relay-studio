import { taskFixture, stepFixture } from './sparseFixture.mts'
import type { SqlStore } from '../contracts.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { installExperience } from './experience.mts'

const planner = stepFixture({ role: 'planner' })
function agent(minor: number, account = 'alpha-private', major = 5, effort = 'low') {
  const modelId = `gpt-${major}.${minor}`
  return {
    agentId: 'codex',
    origin: 'measured',
    providerId: 'openai',
    modelId,
    modelVersion: `${major}.${minor}.1`,
    connection: { connectionId: 'codex-cli', accountKey: account, configVersion: `${modelId}/${effort}` },
  }
}
function seed(db: SqlStore, i: number, pass = true) {
  const id = `task${i}`
  const at = new Date(1700000000000 + i).toISOString()
  const call = {
    ...agent(i, 'alpha-private', 5, i === 2 ? 'high' : 'medium'),
    nodeId: 'planning',
    attemptId: id,
    status: 'succeeded',
    startedAt: at,
    endedAt: at,
    ...(pass ? { resultHash: 'verified' } : { validationError: 'INVALID_PLAN' }),
  }
  const task = {
    id,
    updatedAt: at,
    orchestration: {
      status: pass ? 'completed' : 'failed',
      attempts: [{ id, role: 'planner', nodeId: 'planning', learningGeneration: 0 }],
      invocations: [call],
    },
  }
  db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(id, JSON.stringify(task))
  return task
}
function setup(t: import('node:test').TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT NOT NULL)')
  return db
}

test('production pools native patch versions and effort only for verified account, same role and model family', async (t) => {
  const db = setup(t)
  const learning = installExperience(db, true)
  const query = (
    agent: Parameters<typeof learning.lookup>[0],
    node: { role: string; duty?: string } = planner
  ) => {
    const result = learning.lookup(agent, stepFixture(node), {})
    assert('profile' in result)
    return result.profile
  }
  learning.index(taskFixture(seed(db, 1)))
  learning.index(taskFixture(seed(db, 2)))
  assert.equal(query(agent(6))?.history, null)
  const third = seed(db, 3, false)
  learning.index(taskFixture(third))
  learning.index(taskFixture(third))
  assert.equal(query(agent(6))?.history, 5 / 9)
  const result = query(agent(6))
  assert(result && 'bayes' in result)
  assert.deepEqual(result.bayes, { versions: 3 })
  assert.equal(query(agent(4, 'beta')), null)
  assert.equal(query(agent(4, 'alpha-private', 6)), null)
  assert.equal(query(agent(5), { role: 'planner', duty: 'review' }), null)
  const same = agent(3, 'alpha-private', 5, 'medium')
  for (const patch of [{ accountKey: null }, { connectionId: 'api-custom' }, { configVersion: 'modified' }])
    assert.equal(query({ ...same, connection: { ...same.connection, ...patch } }), null)
  for (const patch of [{ origin: 'simulation' }, { providerId: 'compatible' }, { agentId: 'api-custom' }])
    assert.equal(query({ ...same, ...patch }), null)
  assert.equal(learning.report().strategy, 'bayes')
  assert.deepEqual(learning.report().networks, [])
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='core_networks'").get(), undefined)
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM core_experience').all()), /alpha-private/)
  await learning.close()
})
test('migration reindexes old cohort keys without losing settings or counting removed evidence', async (t) => {
  const db = setup(t)
  db.exec(
    'CREATE TABLE core_learning(id INTEGER PRIMARY KEY,enabled INTEGER NOT NULL,revision INTEGER NOT NULL,generation INTEGER NOT NULL); INSERT INTO core_learning VALUES(1,0,13,0)'
  )
  seed(db, 1)
  seed(db, 2)
  seed(db, 3)
  const learning = installExperience(db)
  assert.equal(learning.report().enabled, false)
  assert.equal(learning.report().profiles.length, 1)
  assert.equal(learning.lookup(agent(4), planner, {}).enabled, false)
  const enabled = learning.change({ action: 'enable', expectedRevision: 13 })
  assert.equal(enabled.profiles[0].history, 6 / 9)
  assert.deepEqual(learning.change({ action: 'reset', expectedRevision: 14, confirmed: true }).profiles, [])
  assert.deepEqual(learning.change({ action: 'rebuild', expectedRevision: 15 }).profiles, [])
  await learning.close()
})
