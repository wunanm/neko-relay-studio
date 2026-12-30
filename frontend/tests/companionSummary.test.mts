import { test } from 'node:test'
import assert from 'node:assert/strict'
import { companionSummary, testCounts } from '../src/channels/companionSummary.ts'

test('card and approval use actual TAP counts, including skipped and todo', () => {
  const partial = {
    kind: 'companion',
    passed: false,
    status: 'partial',
    tests: 3,
    passedTests: 1,
    skipped: 1,
    todo: 1,
  }
  const pass = { kind: 'companion', passed: true, status: 'passed', tests: 2, passedTests: 2 }
  assert.equal(companionSummary([partial]), '配套测试 1/3 通过 · 跳过 1 · 待办 1')
  assert.equal(companionSummary([pass, partial]), '配套测试 3/5 通过 · 跳过 1 · 待办 1')
  assert.equal(companionSummary([pass]), '配套测试 2/2 通过')
  assert.equal(testCounts({ passed: 1, total: 3, skipped: 1, todo: 1 }), '1/3 通过 · 跳过 1 · 待办 1')
})
test('archived totals, missing tests and failed suites never render a full pass', () => {
  assert.equal(companionSummary([{ kind: 'companion', tests: 3, passed: true }]), '配套测试 通过数未知')
  assert.equal(
    companionSummary([{ kind: 'companion', status: 'skipped', passed: false }]),
    '配套测试 未全部运行'
  )
  assert.equal(
    companionSummary([
      { kind: 'companion', status: 'failed', passed: false, passedTests: 0, tests: 2, skipped: 1, todo: 1 },
    ]),
    '配套测试 失败 0/2 通过 · 跳过 1 · 待办 1'
  )
  assert.equal(companionSummary([{ kind: 'type', passed: true }]), '')
})
