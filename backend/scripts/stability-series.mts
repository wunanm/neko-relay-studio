import { evidence } from './verification-evidence.mts'
import type { Invocation, PlanNode } from './verification-evidence.mts'
import { unpackTask } from './verification-evidence.mts'
// Checks made by the controller after an actual abrupt exit. No calls to a
// provider and no changes to the site by the acceptance code.
import { DatabaseSync } from 'node:sqlite'
import { readFile, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { auditMigration } from './stability-directory.mts'

export function stopAt(dir: string, name: string) {
  let files = 0
  return (e: { phase: string; kind?: string; index?: number; count?: number }) => {
    if (e.phase === 'installed' && e.kind === 'file') files++
    const stop =
      name === 'directory'
        ? e.phase === 'installed' &&
          e.kind === 'directory' &&
          e.count !== undefined &&
          e.index === e.count - 1
        : name === 'typescript'
          ? e.phase === 'installed' && files === 1
          : name === 'python'
            ? e.phase === 'recorded' && files === 2
            : e.phase === 'verified'
    if (!stop) return
    writeFileSync(path.join(dir, 'interrupted.json'), JSON.stringify({ ...e, pid: process.pid, files }), {
      flag: 'wx',
    })
    process.kill(process.pid, 'SIGKILL')
  }
}

function snapshot(dir: string) {
  const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  try {
    const tasks = db.prepare('SELECT body FROM core_tasks').all()
    assert.equal(tasks.length, 1)
    const { id, orchestration: s } = unpackTask(db, tasks[0].body)
    const ledger = db
      .prepare(
        'SELECT invocation_id,agent_id,input_tokens,output_tokens FROM core_ledger WHERE task_id=? ORDER BY invocation_id'
      )
      .all(id)
    const journal = db
      .prepare('SELECT body FROM core_writebacks')
      .all()
      .map((r) => JSON.parse(String(r.body)))
    assert.equal(ledger.length, s.invocations.length)
    assert.equal(new Set(ledger.map((r) => r.invocation_id)).size, ledger.length)
    for (const c of s.invocations) {
      const row = ledger.find((r) => r.invocation_id === c.id)
      assert(row)
      assert.equal(row.agent_id, c.agentId)
      assert.equal(row.input_tokens, c.usage?.input ?? null)
      assert.equal(row.output_tokens, c.usage?.output ?? null)
    }
    return { s, id, ledger, journal }
  } finally {
    db.close()
  }
}
const digest = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')

export async function restartSeries({
  dir,
  name,
  source,
  spec,
  fingerprint,
}: {
  dir: string
  name: string
  source: string
  spec: { files: string[]; directoryOps?: object[] }
  fingerprint: (folder: string, excludeDeps: boolean) => Promise<Record<string, string>>
}) {
  const stop = JSON.parse(await readFile(path.join(dir, 'interrupted.json'), 'utf8'))
  const { original } = JSON.parse(await readFile(path.join(dir, 'baseline.json'), 'utf8'))
  const before = snapshot(dir),
    site = path.join(dir, 'site')
  assert.equal(before.id, stop.taskId)
  assert.equal(before.s.status, 'awaiting_merge_approval')
  assert.equal(before.journal.length, 1)
  assert.equal(before.journal[0].pid, stop.pid)
  const expected = { ...original }
  const apply = (f: string, v: string | null) => {
    if (v === null) delete expected[f]
    else expected[f] = v
  }
  for (const step of before.journal[0].steps.slice(0, stop.index + 1)) {
    if (!step.dir) apply(step.path, step.hash)
  }
  assert.deepEqual(await fingerprint(site, true), expected)
  const trace: { phase: string }[] = []
  const api = createOrchestrationApi({
    dataFile: path.join(dir, 'tasks.json'),
    broadcast() {},
    env: {},
    onWriteback: (e) => trace.push(e),
  })
  try {
    await api.start()
    const { body } = await api.handle('GET', `/api/orchestration/tasks/${before.id}`)
    const { task } = evidence(body)
    assert(!task.writebackIssue, task.writebackIssue)
    assert.equal(task.orchestration.status, 'completed')
  } finally {
    api.close()
  }
  assert(trace.some((e) => e.phase === 'restored') && trace.some((e) => e.phase === 'committed'))
  const { id, s, journal, ledger } = snapshot(dir)
  assert.equal(id, before.id)
  assert.deepEqual(journal, [])
  assert.deepEqual(ledger, before.ledger)
  assert.equal(s.subjectHash, before.s.subjectHash)
  assert.deepEqual(s.invocations, before.s.invocations)
  assert.equal(s.decisions.filter((r: { kind: string }) => r.kind === 'writebackRecovery').length, 1)
  assert.equal(s.approvals.filter((r: { gate: string }) => r.gate === 'merge').length, 1)
  assert.deepEqual(
    s.plan.nodes.map((n: PlanNode) => s.assignments[n.id]),
    ['dsh', 'neko:gemini-4-neon-medium', 'codex']
  )
  for (const n of s.plan.nodes)
    assert(
      s.invocations.some(
        (c: Invocation) => c.nodeId === n.id && c.status === 'succeeded' && c.agentId === s.assignments[n.id]
      )
    )
  for (const [f, text] of Object.entries(s.documents)) {
    assert(spec.files.includes(f))
    assert(text === null || typeof text === 'string')
    apply(f, text === null ? null : digest(text))
  }
  const actual = await fingerprint(site, true)
  assert.deepEqual(actual, expected)
  const save = (file: string, data: unknown) =>
    writeFile(path.join(dir, `${file}.json`), JSON.stringify(data, null, 2))
  await save('after', actual)
  await save('recovery', {
    id,
    stop,
    controller: process.pid,
    trace,
    subjectHash: s.subjectHash,
    ledger,
    repairs: s.repairs?.length ?? 0,
    tests: s.testResult?.tests,
    attempts: s.attempts.map((a: { nodeId: string; status: string }) => ({
      node: a.nodeId,
      status: a.status,
    })),
    approvals: s.approvals.map((a: { gate: string }) => a.gate),
  })
  if (spec.directoryOps) {
    assert.equal(s.testResult.tests, 5)
    await save('audit', await auditMigration(source, site, dir))
  }
  console.log('PASS actual write interruption', name, stop.phase, ledger.length)
}
