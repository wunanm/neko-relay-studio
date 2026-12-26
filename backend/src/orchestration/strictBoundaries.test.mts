import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createGrantChecks } from './engine/grantChecks.mjs'
import { stateFixture, stepFixture } from './sparseFixture.mjs'
import { assignPlan } from './scheduler.mjs'

test('历史授权缺少有效的调用次数或时间上限时，不进入付费核验', () => {
  const db = new DatabaseSync(':memory:')
  try {
    let checks = 0
    const { verifiedGrants } = createGrantChecks({
      resources: {
        verifyGrant() {
          checks++
          return { authorized: true }
        },
      },
      participants: () => [],
      hash: JSON.stringify,
    })
    const connection = { connectionId: 'unit-test' }
    const agent = {
      agentId: 'metered',
      priced: true,
      providerId: 'local',
      modelId: 'sample',
      connection,
      current: () => true,
    }
    const now = '2026-01-01T00:00:00Z'
    function verify(limits: object) {
      const grant = {
        kind: 'unknown_quota',
        id: 'grant',
        scope: { connection, providerId: 'local', resourceKeys: ['sample'] },
        limits,
        expiresAt: '2026-01-02T00:00:00Z',
      }
      return verifiedGrants(db, stateFixture({ grants: [grant], policy: { budgets: {} } }), agent, now)
    }
    for (const invalid of [undefined, null, 0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(verify({ maxCalls: invalid, maxWallMs: 60000 }), undefined)
      assert.equal(verify({ maxCalls: 5, maxWallMs: invalid }), undefined)
    }
    assert.equal(checks, 0)
    assert.equal(verify({ maxCalls: 1, maxWallMs: 60000 })?.length, 1)
    assert.equal(checks, 1)
  } finally {
    db.close()
  }
})

test('不要求能力标签的步骤兼容未声明角色列表的本地工友', () => {
  const node = stepFixture({ id: 'summary', role: 'worker', capabilities: [], dependsOn: [], writeScope: [] })
  const state = stateFixture({
    selection: { preferred: [] },
    policy: { preference: 'balanced' },
    plan: { nodes: [node] },
    invocations: [],
    attempts: [],
    planVersion: 1,
  })
  const agent = {
    agentId: 'local',
    health: { status: 'available' },
    async run() {
      return { status: 'succeeded' }
    },
  }
  const result = assignPlan(state.plan, state, [agent])
  assert.equal(result.assignments.summary, 'local')
  assert.ok(!result.decisions[0].reasons.includes('角色匹配'))
})
