import { required } from '../required.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readReview } from './review.mts'

test('Codex 复审要求原文依据，上轮问题未解决或仍有冲突读法时不能通过', () => {
  const draft = '大肥鱼写计划，确认后由大肥鱼撰写、Codex独立审查再执行。'
  const feedback = '计划确认后才开始执行'
  const check = (fields: object) =>
    readReview(
      JSON.stringify({
        quote: 'Codex独立审查再执行',
        reading: '大肥鱼撰写，Codex 审查',
        conflictingReading: null,
        issue: null,
        previousResolved: true,
        ...fields,
      }),
      draft,
      feedback,
      true
    )
  assert.equal(readReview('PASS', draft, feedback, true).passed, false)
  assert.equal(check({ quote: '未出现的原句' }).passed, false)
  assert.equal(check({ previousResolved: false }).reason, feedback)
  const ambiguous = check({ conflictingReading: '审查结束才开始执行' })
  assert.equal(ambiguous.passed, false)
  assert.match(required(ambiguous.reason, 'ambiguous.reason'), /审查结束才开始执行/)
})

test('review parser tolerates a single fenced verdict but never drops a contradictory tail', () => {
  const read = (text: string) => readReview(text, '', undefined, false)
  assert.equal(read('```text\nPASS\n```').passed, true)
  assert.equal(read('PASS\nREVISE: incorrect').passed, false)
  assert.equal(read('REVISE：缺少边界检查').reason, '缺少边界检查')
})
