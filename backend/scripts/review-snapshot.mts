import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
// Review existing evidence in memory only. No task update, workspace write or approval.
import { DatabaseSync } from 'node:sqlite'
import { codexAgent } from '../src/orchestration/drivers/codex/agent.mts'
import {
  compareImages,
  comparisonSchema,
  finishComparison,
  visualPrompt,
} from '../src/orchestration/visualComparison.mts'
import { unpackTask } from './verification-evidence.mts'

const [flag, folder, target] = process.argv.slice(2)
assert.equal(flag, '--live')
const db = new DatabaseSync(path.join(folder, 'orchestration.sqlite'), { readOnly: true })
const [{ body }] = db.prepare('select body from core_tasks').all()
const task = unpackTask(db, body),
  s = task.orchestration
const last = s.invocations.at(-1)
assert.equal(last.kind, 'visual_review')
assert.equal(last.agentId, 'codex')
assert.equal(last.status, 'succeeded')
assert.equal(s.failureReason, 'VISUAL_INCOMPLETE')
const [name] = s.context.attachments
assert.match(name, /^[a-f0-9]{64}\.jpg$/)
const approved = path.join(folder, '.relay', 'attachments', name)
assert.deepEqual(await readFile(approved), await readFile(target))
const v = s.testResult.visual
assert.ok(
  v.observations.length && v.observations.every((r: { verdict: string }) => r.verdict === 'unverified')
)
const agent = codexAgent({ model: last.modelId, effort: last.effort })
const read = db.prepare('select jpeg from core_screenshots where task_id=? and image_id=?')
const detailHash = v.detailId
const evidence = { ...v, recheck: { invocationId: last.id, observations: v.observations }, status: 'pending' }
delete evidence.observations
s.testResult = {
  visual: evidence,
  cases: structuredClone(s.testResult.cases),
  screenshots: structuredClone(s.testResult.screenshots),
}
const result = await compareImages(
  task,
  [approved],
  (id, key) => {
    const jpeg = read.get(id, key)?.jpeg
    return jpeg instanceof Uint8Array ? jpeg : undefined
  },
  (images) =>
    agent.run({
      kind: 'visual_review',
      images,
      signal: AbortSignal.timeout(180000),
      prompt: visualPrompt(task),
      outputSchema: comparisonSchema(s),
      bindAccount: (info) => !!last.connection.accountKey && last.connection.accountKey === info.accountKey,
      onDelta() {},
    })
)
db.close()
assert.equal(result.status, 'succeeded')
assert('summary' in result && typeof result.summary === 'string')
finishComparison(s, { id: 'audit', status: result.status }, result.summary)
console.log(
  JSON.stringify(
    {
      independent: true,
      detailHash,
      usage: result.usage,
      status: evidence.status,
      desktop: evidence.desktop,
      mobile: evidence.mobile,
      observations: evidence.observations,
      issues: s.testResult.detail,
    },
    null,
    2
  )
)
