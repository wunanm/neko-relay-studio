import type { Invocation, Integration } from './verification-evidence.mjs'
import { unpackTask } from './verification-evidence.mjs'
import { DatabaseSync } from 'node:sqlite'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import path from 'node:path'

const dir = path.resolve(process.argv[2])
const get = async (name: string) => JSON.parse(await readFile(path.join(dir, `${name}.json`), 'utf8'))
const { before, files, runtime } = await get('baseline'),
  metrics = await get('metrics')
const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
const { id, orchestration: s } = unpackTask(db, db.prepare('SELECT body FROM core_tasks').get()?.body)
const rows = db
  .prepare('SELECT invocation_id,agent_id,input_tokens,output_tokens FROM core_ledger WHERE task_id=?')
  .all(id)
db.close()
const byAgent: Record<string, { calls: number; known: number; missing: number }> = {}
assert.equal(rows.length, s.invocations.length)
for (const c of s.invocations) {
  const r = rows.find((r) => r.invocation_id === c.id)
  assert(r)
  assert.equal(r.agent_id, c.agentId)
  assert.equal(r.input_tokens, c.usage?.input ?? null)
  assert.equal(r.output_tokens, c.usage?.output ?? null)
  byAgent[c.agentId] ??= { calls: 0, known: 0, missing: 0 }
  const a = byAgent[c.agentId]
  a.calls++
  if (c.usage) a.known += c.usage.input + c.usage.output
  else a.missing++
}
assert.equal(
  Object.values(byAgent).reduce((a, b) => a + b.known, 0),
  metrics.totals.tokens
)
let unchanged = 0
for (const [name, digest] of Object.entries(before)) {
  if (s.status === 'completed' && files.includes(name) && s.documents[name] === null) {
    await assert.rejects(readFile(path.join(dir, 'site', name)), { code: 'ENOENT' })
    continue
  }
  const actual = createHash('sha256')
    .update(await readFile(path.join(dir, 'site', name)))
    .digest('hex')
  if (s.status !== 'completed' || !files.includes(name)) assert.equal(actual, digest)
  if (actual === digest) unchanged++
}
const summary = {
  id,
  runtime,
  status: s.status,
  reason: s.blockedReason,
  ledgerRows: rows.length,
  byAgent,
  totals: metrics.totals,
  unresolved: s.invocations
    .filter((c: Invocation) => c.status === 'unknown')
    .map((c: Invocation) => ({ member: c.agentId, reason: c.reason })),
  recoveries: metrics.recoveries,
  repairs: metrics.repairs.length,
  unchangedIncludingTest: unchanged,
  conflicts: s.integration?.map((g: Integration) => ({
    file: g.file,
    conflicts: g.conflicts,
    status: g.status,
    manual: g.manual,
  })),
  build: s.buildResult?.status,
  tests: s.testResult?.tests,
}
console.log(JSON.stringify(summary, null, 2))
await writeFile(path.join(dir, 'accounts.json'), JSON.stringify(summary, null, 2))
