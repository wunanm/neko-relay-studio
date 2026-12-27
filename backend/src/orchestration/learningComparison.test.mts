import { required } from '../required.mts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareWindow, logistic } from '../../scripts/experiments/learningComparison.mts'
import { predict, trainDecision, fit } from '../../scripts/experiments/decisionNetwork.mts'
const sample = () =>
  Array.from({ length: 32 }, (_, i) => [
    { goal: `goal${i}`, features: ['dev', 'api', 'fix', 'low', i % 2 ? 'script' : 'web'], target: i % 2 },
  ])
test('候选策略使用独立未来窗口，全量重训不能看到未来样本', () => {
  const data = sample(),
    result = compareWindow(data)
  assert.deepEqual([result.training, result.validation, result.future], [18, 6, 8])
  assert.equal(result.results.length, 13)
  assert.ok(result.results.slice(1).every((r) => r.qualified && r.brier < r.baseline))
  for (const [r] of data.slice(24)) r.target = 1 - r.target
  const changed = compareWindow(data)
  assert.deepEqual(
    result.results.map((r) => r.validationLoss),
    changed.results.map((r) => r.validationLoss)
  )
  assert.ok(changed.results.slice(1).every((r) => r.brier > r.baseline))
  data[31][0].goal = 'goal3'
  assert.equal(compareWindow(data).status, 'ineligible')
  assert.equal(compareWindow(data.slice(0, 18)).status, 'collecting')
})
test('遇到新类型时，部署和验证均回退，实验允许部分特征', () => {
  const data = sample(),
    x = ['dev', 'api', 'fix', 'low', 'new']
  for (const fitModel of [fit, logistic]) {
    const net = fitModel(data.flat())
    assert.equal(predict(net, x), undefined)
    assert.equal(required(predict(net, x, 'partial'), 'predict').coverage, 0.8)
  }
  for (const [r] of data.slice(18)) r.features = x
  assert.equal(trainDecision(data.slice(0, 24)).stats.status, 'shadow')
  assert.ok(
    compareWindow(data)
      .results.slice(1)
      .every((r) => !r.qualified && r.coverage === 0)
  )
})
