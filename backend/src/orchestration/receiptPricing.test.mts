import { required } from '../required.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rates, bailianModel } from './drivers/bailian/pricing.mjs'
import { describeReceipt } from './drivers/catalog.mjs'
import { channelReceipts } from './channels.mjs'

const usage = {
  agentId: 'dsh',
  provider: 'bailian',
  model: bailianModel,
  phase: 'usage_recorded',
  billed: null,
  input: 1200,
  output: 300,
}
test('reference rates only match the configured provider and model, with both counts and no bill', () => {
  const result = describeReceipt(usage)
  assert(
    result.reference &&
      typeof result.reference === 'object' &&
      'currency' in result.reference &&
      'micros' in result.reference &&
      'updatedAt' in result.reference &&
      typeof result.reference.updatedAt === 'string'
  )
  assert.equal(result.reference.micros, 1200 * rates.input + 300 * rates.output)
  assert.equal(result.reference.currency, rates.currency)
  assert.ok(rates.source.endsWith(result.reference.updatedAt))
  assert.equal(result.billed, null)
  assert.equal(result.provider, undefined)
  for (const changed of [
    { billed: 0 },
    { billed: 501 },
    { phase: 'released' },
    { phase: 'pending_usage' },
    { input: null },
    { output: -1 },
    { model: 'other' },
    { provider: 'discussion' },
    { agentId: 'api-1' },
  ]) {
    const receipt = describeReceipt({ ...usage, ...changed })
    assert.equal(receipt.reference, undefined)
    assert.equal(receipt.quota, undefined)
  }
})
test('quota recognition checks the provider, preserves real bills and cannot price another route', () => {
  const quota = {
    ...usage,
    agentId: 'neko:gemini-4-carbon-medium',
    provider: 'antigravity',
    model: 'gemini-4-carbon-medium',
  }
  assert.equal(describeReceipt(quota).quota, true)
  assert.equal(describeReceipt({ ...quota, provider: 'discussion' }).quota, undefined)
  assert.equal(describeReceipt({ ...quota, billed: 0 }).quota, undefined)
  assert.equal(describeReceipt({ ...quota, phase: 'released' }).quota, undefined)
  assert.equal(describeReceipt({ ...quota, agentId: 'codex', provider: 'openai' }).quota, true)
})
test('both room snapshots and delta receipts project costs without changing stored history', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`CREATE TABLE core_ledger(invocation_id TEXT PRIMARY KEY,agent_id TEXT,provider TEXT,model TEXT,phase TEXT,input_tokens INTEGER,output_tokens INTEGER,snapshot TEXT,updated_at TEXT);
 CREATE TABLE core_room(id TEXT,channel_id TEXT,peer TEXT,target TEXT,quote TEXT,kind TEXT)`)
    const snapshot = JSON.stringify({ channelId: 'group', usage: { cached: 1000, thinking: 250 } })
    db.prepare("INSERT INTO core_ledger VALUES('chat-message',?,?,?,?,?,?,?,'')").run(
      usage.agentId,
      usage.provider,
      usage.model,
      usage.phase,
      usage.input,
      usage.output,
      snapshot
    )
    const all = channelReceipts(db, 'group')
    assert.deepEqual(channelReceipts(db, 'group', ['message']), all)
    const reference = all[0].reference
    assert(reference && typeof reference === 'object' && 'micros' in reference)
    assert.equal(reference.micros, 1200 * rates.input + 300 * rates.output)
    assert.equal(all[0].billed, null)
    assert.equal(required(db.prepare('SELECT snapshot FROM core_ledger').get(), 'get').snapshot, snapshot)
  } finally {
    db.close()
  }
})
