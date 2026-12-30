import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deliveryAdvice } from '../src/channels/deliveryAdvice.ts'

type Info = Parameters<typeof deliveryAdvice>[0]
const card = (extra: Partial<Info>) =>
  deliveryAdvice({
    id: 'job',
    updatedAt: 'time',
    nodes: [],
    files: ['demo.ts'],
    status: 'awaiting_merge_approval',
    hasDiff: true,
    ...extra,
  })
test('unknown outcome and approvals take precedence over build or test results', () => {
  assert.match(
    card({ status: 'blocked', reason: 'EXTERNAL_OUTCOME_UNKNOWN', budgetReason: 'CALL_LIMIT' }),
    /暂勿重复/
  )
  assert.match(card({ status: 'awaiting_approval', reason: 'COMPANION_APPROVAL' }), /权限/)
  assert.match(card({ status: 'needs_revision', reason: 'REWORK_LIMIT' }), /修改前后/)
  assert.match(card({ status: 'blocked', budgetReason: 'CALL_LIMIT' }), /已保存/)
  assert.equal(card({ status: 'running' }), '')
})
test('partial builds, empty, skipped and missing counts never become a full test result', () => {
  assert.match(card({ partialBuild: true }), /范围有限，缺少行为测试证据/)
  for (const test of [
    { status: 'passed', passed: 0, total: 0 },
    { status: 'passed', total: 2 },
    { status: 'passed', total: 2, passed: 1, todo: 1 },
    { status: 'passed', total: 2, passed: 2, skipped: 1 },
  ])
    assert.match(card({ test }), /未全部核实/)
  assert.match(card({ targeted: [{ kind: 'companion', passed: true, tests: 5 }] }), /未全部核实/)
  assert.match(card({ targeted: [{ kind: 'type', passed: false, status: 'unavailable' }] }), /未运行/)
})
test('a review recommendation does not authorize merge or override a failed check', () => {
  const test = { status: 'passed', total: 3, passed: 3 }
  assert.match(card({ test, targeted: [{ kind: 'type', passed: false, status: 'failed' }] }), /失败/)
  assert.match(card({ test }), /审阅当前差异/)
  assert.match(card({ test, hasDiff: false }), /候选版本/)
  assert.equal(card({ status: 'completed', test }), '')
  assert.equal(card({ files: [] }), '')
})

test('draft warnings appear beside review advice without hiding skipped or failed checks', () => {
  const detail = '输入校验正则发生变化。'
  const warning = { kind: 'text', status: 'partial', passed: false, partial: true, detail } as const
  const skipped = { kind: 'companion', status: 'skipped', passed: false } as const
  assert.match(card({ targeted: [warning] }), /正则.*行为测试/)
  assert.match(card({ targeted: [skipped, warning] }), /正则.*未运行/)
  assert.match(card({ targeted: [warning, { kind: 'type', passed: false, status: 'failed' }] }), /失败/)
  assert.doesNotMatch(card({ targeted: [warning], status: 'awaiting_approval' }), /正则/)
})

test('missing local checks and quote limits point to the applicable next step', () => {
  const partial = {
    kind: 'type',
    status: 'partial',
    passed: false,
    partial: true,
    detail: '缺少依赖或类型声明',
  } as const
  const skipped = {
    kind: 'companion',
    status: 'skipped',
    passed: false,
    detail: '未匹配到唯一的已授权同目录同名测试，不会自动执行其他测试',
  } as const
  assert.match(card({ targeted: [partial] }), /补查当前草稿.*跨目录检查类型.*本机/)
  assert.match(card({ targeted: [skipped] }), /指定一份测试/)
  assert.match(card({ targeted: [partial, skipped] }), /跨目录检查类型.*指定一份测试/)
  assert.doesNotMatch(
    card({ targeted: [{ ...partial, detail: '原始快照中已有相同诊断，未能完整通过。' }] }),
    /跨目录检查类型/
  )
  assert.match(card({ status: 'blocked', budgetReason: 'COST_LIMIT' }), /预留.*缩小/)
})
