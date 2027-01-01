import assert from 'node:assert/strict'
import test from 'node:test'
import { required } from '../required.mts'
import { readReview, reviewPrompt, reviewSchema } from './review.mts'

test('structured review binds one exact quote to the decoded submission and checks both files', () => {
  const prompt = reviewPrompt('calculate size', 'a.ts\nreturn 1\nb.ts\nreturn 2', undefined, true, [])
  assert.match(prompt, /解码后的 submission/)
  assert.match(prompt, /不能拼接/)
  assert.match(prompt, /全部文件/)
  assert.match(prompt, /初审.*null/)
  assert.match(reviewSchema.properties.quote.description, /submission/)
  const retry = reviewPrompt('calculate size', 'a.ts\nreturn 1', 'overflow', true, [])
  assert.match(retry, /previousResolved.*true.*false/)
})

test('malformed structured feedback cannot pass or store rejected excerpts as an objection', () => {
  const submission = 'a.ts\nreturn 1\nb.ts\nreturn 2'
  const baseline = {
    quote: 'return 1',
    reading: 'both constants match',
    issue: null,
    conflictingReading: null,
    previousResolved: null,
  }
  const check = (change: object) =>
    readReview(JSON.stringify({ ...baseline, ...change }), submission, undefined, true)
  assert.equal(check({}).passed, true)
  for (const quote of ['requirement', 'return 1 ... return 2', 'b.ts\\nreturn 2', '   ']) {
    assert.deepEqual(check({ quote }), { passed: false, invalidField: 'quote' })
  }
  for (const [field, value] of Object.entries({
    reading: null,
    issue: ' ',
    conflictingReading: 42,
    previousResolved: true,
  })) {
    assert.deepEqual(check({ [field]: value }), { passed: false, invalidField: field })
  }
  assert.deepEqual(readReview('PASS', submission, undefined, true), { passed: false, invalidField: 'json' })
  assert.equal(check({ issue: 'overflow' }).reason, 'overflow')
})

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
