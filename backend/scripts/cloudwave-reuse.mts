import type { PlanNode } from './verification-evidence.mts'
import { unpackTask } from './verification-evidence.mts'
// Offline counterfactual: replay the first presentation repair against actual
// attempts, invoke the same reuse decision, then rebuild. No model calls.
import './verification-temp.mts'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { reuseIntegration } from '../src/orchestration/staticWeb.mts'
import { advance } from '../src/orchestration/graph.mts'
import { integrationBuild } from '../src/orchestration/moduleBuild.mts'

const db = new DatabaseSync(path.join(process.argv[2], 'orchestration.sqlite'), { readOnly: true })
function readBenchmarkState() {
  try {
    const [{ body }] = db.prepare('select body from core_tasks').all()
    return unpackTask(db, body).orchestration
  } finally {
    db.close()
  }
}
const s = readBenchmarkState()
const r = s.repairs[0]
assert.equal(r.reason, 'browser_test')
const nodes = s.plan.nodes
const integrator = nodes.find((n: PlanNode) => n.duty === 'integrator')
const original: Record<string, string> = {},
  repaired = []
s.nodeStates = {}
s.outputs = {}
for (const n of nodes) {
  const attempts = s.attempts.filter(
    (a: { nodeId: string; status: string; files?: object }) =>
      a.nodeId === n.id && a.status === 'succeeded' && a.files
  )
  original[n.id] = attempts[0].id
  const pending = n === integrator
  const changed = !pending && r.nodeIds.includes(n.id)
  const chosen = attempts[changed ? 1 : 0]
  if (changed) repaired.push(n.id)
  s.outputs[n.id] = { files: chosen.files }
  s.nodeStates[n.id] = pending
    ? { status: 'pending', repairRound: r.round }
    : { status: 'succeeded', currentAttemptId: chosen.id }
}
Object.assign(s, {
  status: 'running',
  repairs: [r],
  testResult: undefined,
  documents: undefined,
  buildResult: undefined,
  repairCheckpoint:
    s.repairCheckpoint?.round === r.round
      ? s.repairCheckpoint
      : {
          reason: r.reason,
          round: r.round,
          planVersion: s.planVersion,
          attempts: original,
          nodeIds: repaired,
        },
})
delete r.reused
reuseIntegration(s, new Date().toISOString())
assert.equal(s.nodeStates[integrator.id].currentAttemptId, original[integrator.id])
assert.equal(advance(s)?.status, 'testing')
const build = await integrationBuild(s, AbortSignal.timeout(30000))
assert.equal(build.status, 'passed')
const dir = await mkdtemp(path.join(tmpdir(), 'neko-reuse-'))
await mkdir(path.join(dir, 'site'))
for (const name of [...s.project.files, ...s.project.references]) {
  assert.ok(['index.html', 'styles.css', 'shelf.js', 'music.js', 'art.js', 'app.js'].includes(name))
  await writeFile(path.join(dir, 'site', name), s.documents[name] ?? s.project.source[name])
}
console.log(dir)
