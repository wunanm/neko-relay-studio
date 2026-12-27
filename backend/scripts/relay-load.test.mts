import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  gradeRepair,
  hasUsage,
  loadRange,
  overlap,
  type RelayMessage,
  repairCases,
  wave,
} from './relay-load.mts'

test('targeted repairs select explicit cases once without accepting an accidental range or duplicate', () => {
  assert.deepEqual(repairCases(['142', '146']), [142, 146])
  assert.deepEqual(repairCases(['0']), [0])
  for (const args of [[], ['01'], ['-1'], ['1.2'], ['142', '142'], ['10000'], [...'123456789']])
    assert.throws(() => repairCases(args))
})

test('repair proof requires the first zero and the actual revised candidate with an independent reviewer', () => {
  const sample: RelayMessage[] = [
    { id: 'a1', sender: 'a', kind: 'reply', text: '0' },
    { id: 'b1', sender: 'a', kind: 'relay', text: '请检查', target: 'b' },
    { id: 'b2', sender: 'b', kind: 'reply', text: '要改成 42 喵~', quote: 'b1' },
    { id: 'a2', sender: 'b', kind: 'relay', text: '请修订', target: 'a' },
    { id: 'a3', sender: 'a', kind: 'reply', text: '42', quote: 'a2' },
    { id: 'b3', sender: 'a', kind: 'relay', text: '请复审', target: 'b' },
    { id: 'b4', sender: 'b', kind: 'reply', text: '正确喵！', quote: 'b3' },
    {
      id: 'end',
      sender: 'system',
      kind: 'notice',
      text: '',
      relay: { candidate: 'a3', reworks: 1, kind: 'reviewed' },
    },
  ]
  const grade = (input: RelayMessage[]) => gradeRepair(input, 'a', 'b')
  assert.deepEqual(grade(sample), { firstZero: true, revision: true })
  assert.equal(gradeRepair(sample, 'a', 'a').revision, false)
  assert.equal(grade(sample.slice(0, -2)).revision, false)
  sample[0].text = '42'
  assert.equal(grade(sample).firstZero, false)
  sample[0].text = '0'
  sample[4].quote = 'b1'
  assert.equal(grade(sample).revision, false)
  sample[4].quote = 'a2'
  sample[7].relay = { candidate: 'a1', reworks: 1, kind: 'reviewed' }
  assert.equal(grade(sample).revision, false)
})

test('usage in a successful measured answer cannot be missing, artificial or unsettled', () => {
  const step = { phase: 'usage_recorded', input: 2345, output: 12 }
  assert.ok(hasUsage(step))
  for (const n of [0, -1, null, Number.NaN, 0.5]) {
    assert.ok(!hasUsage({ ...step, input: n }))
    assert.ok(!hasUsage({ ...step, output: n }))
  }
  assert.ok(!hasUsage({ ...step, phase: 'pending_usage' }))
})

test('nonthrowing wrong answers and duplicate samples are failed even when all calls were measured', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'neko-wave-'))
  t.after(() => rm(temp, { force: true, recursive: true }))
  const file = path.join(temp, 'ledger.db')
  const db = new DatabaseSync(file)
  try {
    db.exec(
      'CREATE TABLE core_ledger(invocation_id,model,phase,input_tokens,output_tokens,snapshot,updated_at)'
    )
    const write = db.prepare("INSERT INTO core_ledger VALUES (?, 'demo','usage_recorded', 125, 18, ?, ?)")
    for (const channelId of [142, 146])
      for (let i = 0; i < 4; i++) {
        const reservedAt = new Date(1000 * i).toISOString()
        const snapshot = JSON.stringify({ channelId, reservedAt, timing: { elapsedMs: 500 } })
        write.run(`chat-${channelId}-${i}`, snapshot, new Date(1000 * i + 500).toISOString())
      }
  } finally {
    db.close()
  }
  const run = (indices: number[], fail?: number) =>
    wave(
      [142, 146],
      async () => {},
      file,
      indices.map((index) => ({ index, passed: index !== fail }))
    )
  assert.equal((await run([146, 142])).passed, true)
  const incomplete = await run([146, 142], 146)
  assert.equal(incomplete.passed, false)
  assert.equal(incomplete.complete, 1)
  assert.deepEqual(incomplete.failed, [146])
  const duplicated = await run([142, 142])
  assert.equal(duplicated.passed, false)
  assert.deepEqual(duplicated.failed, [142, 146])
})
test('load limits require a bounded wave and an explicit case range', () => {
  assert.deepEqual(loadRange(['4', '20']), [20, 21, 22, 23])
  for (const args of [
    [],
    ['8'],
    ['8', '-4'],
    ['4', '1.5'],
    ['1', '20'],
    ['32', '10'],
    ['8', '200'],
    ['8', '10', 'repeat'],
  ])
    assert.throws(() => loadRange(args))
})
test('concurrency is measured from in-flight intervals, not total calls or adjacent waves', () => {
  assert.equal(overlap([]), 0)
  assert.equal(
    overlap([
      { start: 0, end: 4 },
      { start: 4, end: 5 },
      { start: 9, end: 9 },
    ]),
    1
  )
  assert.equal(
    overlap([
      { start: 3, end: 9 },
      { start: 0, end: 5 },
      { start: 1, end: 12 },
      { start: 8, end: 10 },
    ]),
    3
  )
})
