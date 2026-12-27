import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RuntimeMember } from '../contracts.mjs'
import { assignPlan, chooseTriageModel } from './scheduler.mts'
import { stateFixture, stepFixture } from './sparseFixture.mts'

function agent(agentId: string, modelId: string, providerId = 'local'): RuntimeMember {
  return {
    agentId,
    providerId,
    modelId,
    capabilities: { tags: ['text'] },
    health: { status: 'available' },
    async run() {
      throw Error('Selection must not make a model call')
    },
  }
}
const author = agent('author', 'gpt-5')
const sibling = agent('sibling', 'openai/gpt-4')
const other = agent('other', 'claude-haiku')
const fast = agent('fast', 'deepseek-flash')
const warm = { ...fast, agentId: 'warm', capabilities: { tags: ['text'], acp: { state: 'connected' } } }
const seats = [author, sibling, other]

const work = stepFixture({
  id: 'work',
  role: 'developer',
  duty: 'developer',
  capabilities: ['text'],
  writeScope: [],
  dependsOn: [],
  selection: { pinned: 'author' },
})
const check = stepFixture({
  id: 'review',
  role: 'reviewer',
  duty: 'reviewer',
  capabilities: ['text'],
  writeScope: [],
  dependsOn: ['work'],
  independenceRequired: true,
})
const state = (agents: RuntimeMember[] = seats, extra: object = {}) =>
  stateFixture({
    mode: 'smart',
    selection: { preferred: agents.map((a) => a.agentId), candidates: agents.map((a) => a.agentId) },
    policy: { preference: 'balanced', budgets: {} },
    plan: { nodes: [work, check] },
    planVersion: 0,
    attempts: [],
    invocations: [],
    ...extra,
  })

test('L1 prioritizes a connected low latency member and falls back without invoking anyone', () => {
  const pool = [author, fast, warm]
  const job = state(pool)
  assert.equal(chooseTriageModel(job, pool), warm)
  assert.equal(chooseTriageModel(job, [author, fast]), fast)
  assert.equal(chooseTriageModel(job, [author]), undefined)
  const low = { ...author, reasoningEffort: 'low' }
  assert.equal(chooseTriageModel(job, [low]), low)
  assert.equal(chooseTriageModel(state(seats), seats), other)
})

test('selection checks the current account, budget, capability and authorized roster before assigning L1', () => {
  for (const change of [
    { metered: true },
    { priced: true },
    { explicit: true },
    { health: { status: 'available', remaining: 0 } },
    { health: { status: 'unavailable' } },
    { current: () => false },
    {
      current: () => {
        throw Error('connection closed')
      },
    },
    { capabilities: { tags: ['text'], roles: ['developer'] } },
    { capabilities: { tags: [] } },
  ]) {
    const pool = [fast, { ...warm, ...change }]
    assert.equal(chooseTriageModel(state(pool), pool), fast)
  }
  const outsideRoster = { ...warm, current: () => assert.fail('unauthorized seat should not even be probed') }
  const team = { mode: 'fixed', members: ['fast'] }
  const restricted = state([fast, warm], { planning: { team } })
  assert.equal(chooseTriageModel(restricted, [fast, outsideRoster]), fast)
  assert.equal(chooseTriageModel(state([fast]), [fast, outsideRoster]), fast)
})

test('the independent reviewer uses another provider or model family without overriding a pin', () => {
  const job = state()
  assert.deepEqual(assignPlan(job.plan, job, seats).assignments, { work: 'author', review: 'other' })
  const provider = agent('other', 'gpt-5', 'alternate')
  assert.equal(assignPlan(job.plan, job, [author, sibling, provider]).assignments.review, 'other')
  assert.equal(assignPlan(job.plan, job, [author, sibling]).assignments.review, 'sibling')
  const pinned = state(seats, { plan: { nodes: [work, { ...check, selection: { pinned: 'sibling' } }] } })
  assert.equal(assignPlan(pinned.plan, pinned, seats).assignments.review, 'sibling')
  const unavailable = state(seats, { plan: { nodes: [work, { ...check, selection: { pinned: 'author' } }] } })
  assert.throws(() => assignPlan(unavailable.plan, unavailable, seats), { code: 'NEED_DISTINCT_AGENTS' })
})

test('team assignment considers family across all author slots and preserves required roles', () => {
  const extra = agent('extra', 'codex-mini')
  const pool = [...seats, extra]
  const second = { ...work, id: 'second', selection: { pinned: 'sibling' } }
  const nodes = [work, second, { ...check, dependsOn: ['work', 'second'] }]
  const team = { mode: 'auto', members: pool.map((a) => a.agentId), size: 3, roles: {} }
  const job = state(pool, { plan: { nodes }, planning: { team } })
  assert.deepEqual(assignPlan(job.plan, job, pool).assignments, {
    work: 'author',
    second: 'sibling',
    review: 'other',
  })
  const fixed = {
    ...team,
    mode: 'fixed',
    members: ['author', 'sibling', 'extra'],
    roles: { extra: 'reviewer' },
  }
  const restricted = state(pool, { plan: { nodes }, planning: { team: fixed } })
  assert.equal(assignPlan(restricted.plan, restricted, pool).assignments.review, 'extra')
})

test('a one-off L1 classifier need not take an execution seat, while a named L2 planner remains required', () => {
  const pool = [author, fast]
  const plan = { nodes: [{ ...work, selection: undefined }] }
  const planning = { team: { mode: 'auto', members: ['author', 'fast'], size: 1 } }
  const record = { plan, planning, invocations: [{ kind: 'planner', agentId: 'fast' }] }
  const light = state(pool, { ...record, decisionTier: 'L1' })
  assert.equal(assignPlan(light.plan, light, pool).assignments.work, 'author')
  const full = state(pool, { ...record, decisionTier: 'L2' })
  assert.equal(assignPlan(full.plan, full, pool).assignments.work, 'fast')
})
