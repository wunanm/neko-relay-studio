import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/channels/receiptCost.ts', import.meta.url))],
  write: false,
  bundle: true,
  platform: 'node',
  format: 'esm',
})
const { recentCost, receiptCost, callsInRoom, missingReceipts, inProgress } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
)
const phase = 'usage_recorded'
test('咨询估算精确到微元，实付零元优先，额度不折算为金额', () => {
  const estimated = { phase, billed: null, reference: { micros: 20 } }
  assert.equal(receiptCost(estimated), '约 ¥0.00002（参考估算，非最终账单）')
  assert.equal(receiptCost({ ...estimated, billed: 0 }), '已核定 ¥0.00')
  assert.equal(receiptCost({ phase, quota: true }), '额度消耗')
  assert.equal(receiptCost({ phase }), '金额未核定')
  assert.equal(receiptCost({ phase: 'released' }), '')
})
test('最近回执的估算、核定、额度与未核定各自汇总，排除待用量和已释放记录', () => {
  const rows = [
    { phase, billed: 1000000 },
    { phase, quota: true },
    { phase },
    { phase, billed: null, reference: { micros: 12000 } },
    { phase, reference: { micros: 13000 } },
    { phase: 'pending_usage' },
    { phase: 'released' },
  ]
  assert.equal(
    recentCost(rows),
    '最近 5 笔用量回执\n已核定 1 笔 · ¥1.00\n2 笔约 ¥0.025（参考估算，非最终账单）\n额度消耗 1 笔\n金额未核定 1 笔'
  )
  assert.equal(recentCost([]), '')
})

test('只读浏览按独立模型调用计量，只扣除尚在进行的记录', () => {
  const jobs = [{ key: 'ask' }]
  const done = { messageId: 'ask', phase, explore: 'ask', input: 20, output: 1 }
  const next = { messageId: 'ask-read-1', explore: 'ask', phase: 'pending_usage', input: null, output: null }
  const room = { channel: { usage: { calls: 8, missing: 2 } }, receipts: [next, done] }
  assert.equal(inProgress(done, jobs), false)
  assert.equal(inProgress(next, jobs), true)
  assert.equal(callsInRoom(room, jobs), 8)
  assert.equal(callsInRoom({ ...room, receipts: [next] }, jobs), 8)
  assert.equal(callsInRoom(room, [...jobs, { key: 'another' }]), 9)
  assert.equal(missingReceipts(room, jobs), 1)
  assert.equal(missingReceipts(room, []), 2)
  assert.equal(missingReceipts({ ...room, receipts: [{ ...next, phase: 'released' }] }, jobs), 2)
})
