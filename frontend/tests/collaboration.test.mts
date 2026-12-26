import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/channels/collaboration.ts', import.meta.url))],
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
})
const { readingList, tableOrder, tableEstimate, minuteText, sessionDisplay } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)

const roster = ['猫猫', '小龙', '阿明', '小鱼'].map((id) => ({
  id,
  key: `${id}1`,
  role: '内容不得作为执行权限',
}))
test('roundtable explicitly counts every selected speaker, optional response and minutes call', () => {
  for (let count = 2; count <= 4; count++) {
    for (const challenge of [false, true]) {
      for (const summarize of [false, true]) {
        const seats = roster.slice(0, count)
        const order = tableOrder(seats, challenge, summarize)
        assert.deepEqual(order, {
          mode: 'roundtable',
          members: seats.map(({ id, key }) => ({ id, key })),
          rounds: challenge ? 2 : 1,
          summarize,
          limit: count + (challenge ? count : 0) + (summarize ? 1 : 0),
        })
      }
    }
  }
})
test('estimates count the lead speaker one extra time for minutes and identify missing rates', () => {
  const plan = tableOrder(roster.slice(0, 2), true, true)
  const lead = { recent: { min: 600, max: 3500, n: 4 } }
  assert.deepEqual(tableEstimate(plan, '议题', [lead, { recent: { min: 500, max: 3200, n: 5 } }]), {
    min: 2800,
    max: 3500 * 3 + 3200 * 2 + 8 * 600,
    fallback: false,
  })
  const sample = { recent: { min: 114, max: 114, n: 1 } }
  const sparse = tableEstimate(plan, '议题', [sample, sample])
  assert.ok(sparse.fallback && sparse.max > sparse.min)
  const estimate = tableEstimate(plan, '议题', [lead, undefined])
  assert.equal(estimate.fallback, true)
  assert.ok(estimate.max > estimate.min && estimate.min > 300)
})
test('minutes transfer is plain text and does not include unrelated meeting data', () => {
  const text = minuteText({
    consensus: ['采用测试喵~'],
    differences: [],
    options: ['建立样例', '手动回归'],
    key: 'secret',
  })
  assert.equal(text, '共识\n• 采用测试喵~\n\n核心分歧\n• 暂无\n\n待拍板选项\n• 建立样例\n• 手动回归')
})
test('project audit lists unique file ranges only, without copying source or binding identifiers', () => {
  const row = { path: 'src/App.ts', startLine: 4, endLine: 7, text: 'code', binding: 'id' }
  assert.deepEqual(readingList([row, row, { ...row, endLine: 4 }]), [
    'src/App.ts · 第 4–7 行',
    'src/App.ts · 第 4 行',
  ])
})
test('roundtable omits only matching internal turns and completed minutes, preserving failed evidence', () => {
  const replies = [
    { id: 'start', kind: 'ask' },
    { id: 'hop', kind: 'relay' },
    { id: 'other', kind: 'relay' },
    { id: 'notice', relay: { mode: 'roundtable', kind: 'discussed', minutes: {}, candidate: 'minutes' } },
    { id: 'failed', relay: { mode: 'roundtable', kind: 'failed', minutes: {}, candidate: 'partial' } },
    { id: 'normal', relay: { candidate: 'draft' } },
  ]
  const result = sessionDisplay(replies, [{ mode: 'roundtable', messageId: 'hop', stage: 'challenge' }])
  assert.deepEqual([...result.skip], ['hop', 'minutes'])
  assert.equal(result.phases.get('hop'), 'challenge')
})
test('retain a single accessible audit on reload or hidden model replies', () => {
  const reply = { kind: 'reply', id: 'reply', quote: 'question', profile: { exploration: {} } }
  assert.deepEqual([...sessionDisplay([reply], []).auditsOnReply], ['question'])
  assert.equal(sessionDisplay([{ ...reply, collapsed: 1 }], []).auditsOnReply.size, 0)
})

test('roundtable stages survive receipt eviction, including reply-only fallback', () => {
  const state = sessionDisplay(
    [
      { id: 'speaker', kind: 'relay', profile: { roundtableStage: 'blind' } },
      { id: 'counter', kind: 'relay' },
      { id: 'counter-reply', kind: 'reply', quote: 'counter', profile: { roundtableStage: 'challenge' } },
      { id: 'summary', kind: 'ask', profile: { roundtableStage: 'minutes' } },
    ],
    []
  )
  assert.deepEqual([...state.skip], ['speaker', 'counter'])
  assert.deepEqual(
    [...state.phases.entries()],
    [
      ['speaker', 'blind'],
      ['counter', 'challenge'],
      ['summary', 'minutes'],
    ]
  )
})
