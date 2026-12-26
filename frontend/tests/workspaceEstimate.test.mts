import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/channels/workspaceEstimate.ts', import.meta.url))],
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
})
const { effectiveHistory, historyBudget, workspacePayload, receiptSummary } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)
const scope = { direct: false, groupHistory: true, thread: '', fresh: false }
const ask = (id: string, extra = {}) => ({ sender: 'user', text: id, kind: 'ask', id, ...extra })
test('workspace estimate respects quote priority, visibility, batch de-duplication and character limits', () => {
  const rows = [
    ask('old'),
    ask('pair', { batch: 'x' }),
    ask('pair2', { batch: 'x' }),
    ask('local', { kind: 'note' }),
    ask('withdrawn', { kind: 'withdrawn' }),
    ask('hidden', { collapsed: 1 }),
    ask('topic', { thread: 'old' }),
    ask('recent'),
  ]
  const names = (props: object) =>
    effectiveHistory(rows, { ...scope, ...props }).map((row: { text: string }) => row.text)
  assert.deepEqual(names({}), ['old', 'pair2', 'recent'])
  assert.deepEqual(names({ groupHistory: false }), [])
  assert.deepEqual(names({ groupHistory: false, quote: 'old' }), ['old'])
  assert.deepEqual(names({ thread: 'old' }), ['topic', 'old'])
  assert.deepEqual(names({ thread: 'old', fresh: true }), [])
  const many = Array.from({ length: 26 }, (_, index) => ask(String(index)))
  assert.deepEqual(
    effectiveHistory(many, { ...scope, quote: '0' }).map((row: { text: string }) => row.text),
    [...Array.from({ length: 23 }, (_, index) => String(index + 3)), '0']
  )
  const long = many.map((row) => ({ ...row, text: '文'.repeat(1500) }))
  assert.deepEqual(
    effectiveHistory(long, scope).map((row: { text: string }) => row.text.length),
    [500, ...Array(21).fill(1500)]
  )
  assert.deepEqual(
    effectiveHistory(long, { ...scope, direct: true, budget: 4000 }).map(
      (row: { text: string }) => row.text.length
    ),
    [1000, 1500, 1500]
  )
})
test('budget accounts for model context, prompt, images and source files', () => {
  assert.equal(historyBudget(131072, '', []), 32000)
  assert.equal(historyBudget(8192, 'text', [{ text: 'a'.repeat(2048) }, { image: 'base64' }]), 1122)
  assert.equal(historyBudget(undefined, 'a'.repeat(21000), []), 0)
})
test('only explicitly attached task records and local text files count', () => {
  const task = {
    command: '字'.repeat(6500),
    collaborationRecords: Array.from({ length: 10 }, (_, index) => [String(index)]),
  }
  const plain = workspacePayload([], '正文', undefined, [])
  assert.deepEqual(plain.project, [])
  assert.equal(plain.draftTokens, 2)
  const context = workspacePayload([], '正文', task, [{ name: '附件', text: '字'.repeat(35) }])
  assert.equal(context.fileTokens, 37)
  assert.equal(context.project[0].length, 6000)
  assert.equal(context.project.length, 9)
  assert.deepEqual(context.project[1], ['2'])
})
test('recent cache figures match selected worker, model and effort', () => {
  const route = { agentId: 'a', driver: 'D', modelId: 'm', effort: 'high' }
  const receipt = {
    at: '1',
    memberId: 'cat',
    agentId: 'a',
    driver: 'D',
    model: 'm',
    effort: 'high',
    phase: 'usage_recorded',
    input: 10,
    output: 2,
    cached: 4,
  }
  const reports = [
    receipt,
    { ...receipt, at: '3', effort: 'low', cached: 8 },
    { ...receipt, at: '2', memberId: 'fish', cached: 5 },
  ]
  assert.equal(receiptSummary(reports, route, 'cat', false).latest.cached, 4)
  assert.equal(receiptSummary(reports, route, 'other', false).latest, undefined)
  assert.equal(receiptSummary(reports, { ...route, imagePreset: 'pic' }, 'cat', true).latest, undefined)
  assert.equal(receiptSummary(reports, route, 'cat', false).members[0][1].total, 36)
})
