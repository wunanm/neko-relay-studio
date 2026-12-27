import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validatePlan, candidateIds } from './planValidator.mts'

const build = {
  id: 'build',
  goal: '实现',
  role: 'developer',
  difficulty: 'low',
  capabilities: ['code'],
  dependsOn: [],
  deliverables: ['src/a'],
  acceptanceIds: ['result'],
  writeScope: ['src'],
}
const review = {
  ...build,
  id: 'review',
  role: 'reviewer',
  goal: '审核',
  independenceRequired: true,
  dependsOn: ['build'],
  writeScope: [],
  capabilitiesAnyOf: ['review', 'test'],
}
const plan = {
  schemaVersion: 1,
  goal: '交付',
  taskType: 'feature_development',
  complexity: 'low',
  risk: 'low',
  assumptions: [],
  blockingQuestions: [],
  strategy: 'relay',
  acceptanceCriteria: [{ id: 'result', description: '检查结果' }],
  nodes: [review, build],
}
const context = { mode: 'smart', writeScopes: ['src'] }
const agents = ['a', 'b'].map((agentId) => ({
  agentId,
  health: { status: 'available' },
  capabilities: { tags: ['code', 'review'] },
  enforcement: { fileWrite: 'engine_mediated' },
}))

test('依赖优先排序，未答问题阻止自动执行', () => {
  assert.deepEqual(validatePlan(plan, context), { order: ['build', 'review'], blocked: false })
  assert.equal(validatePlan({ ...plan, blockingQuestions: ['选择版本'] }, context).blocked, true)
})

test('拒绝循环、无上游的独立审查和无人负责的验收项', () => {
  assert.throws(
    () => validatePlan({ ...plan, nodes: [review, { ...build, dependsOn: ['review'] }] }, context),
    { code: 'DEPENDENCY_CYCLE' }
  )
  assert.throws(() => validatePlan({ ...plan, nodes: [build, { ...review, dependsOn: [] }] }, context), {
    code: 'INVALID_REVIEW_TARGET',
  })
  assert.throws(() => validatePlan({ ...plan, nodes: [{ ...build, acceptanceIds: [] }] }, context), {
    code: 'UNUSED_CRITERION',
  })
})

test('并行写目录不能重叠，也不能越过授权根目录', () => {
  const second = { ...build, id: 'b', writeScope: ['src/a'] }
  assert.throws(() => validatePlan({ ...plan, nodes: [build, second] }, context), { code: 'WRITE_CONFLICT' })
  assert.throws(() => validatePlan({ ...plan, nodes: [{ ...build, writeScope: ['src2'] }] }, context), {
    code: 'WRITE_OUT_OF_SCOPE',
  })
})

test('单人限定和自定义指定不能被自动换人绕过', () => {
  assert.deepEqual(candidateIds(build, { agents, mode: 'single', singleAgent: 'a' }), ['a'])
  const pinned = { ...build, selection: { pinned: 'b' } }
  assert.throws(() => validatePlan({ ...plan, nodes: [pinned] }, context), { code: 'MEMBER_OVERRIDE' })
  assert.throws(() => candidateIds(pinned, { agents, mode: 'custom', selection: { candidates: ['a'] } }), {
    code: 'PINNED_MEMBER_UNAVAILABLE',
  })
})

test('独立审查排除沿用改动的作者，来源未确定时等待', () => {
  const authorsByTarget = new Map([['build', ['a']]])
  assert.deepEqual(candidateIds(review, { agents, mode: 'smart', authorsByTarget }), ['b'])
  assert.throws(() => candidateIds(review, { agents, mode: 'smart' }), { code: 'REVIEW_TARGET_PENDING' })
})
