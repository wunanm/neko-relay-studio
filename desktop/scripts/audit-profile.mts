import { unpackTask } from '../../backend/src/orchestration/taskStorage.mts'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import assert from 'node:assert/strict'

export function auditProfile(profile: string) {
  const db = new DatabaseSync(path.join(profile, 'data', 'orchestration.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA quick_check').get()?.quick_check, 'ok')
    const records = db
      .prepare('SELECT body FROM core_tasks ORDER BY id')
      .all()
      .map((r) => unpackTask(db, String(r.body)))
    const rows = db
      .prepare(
        'SELECT invocation_id,input_tokens,output_tokens,phase FROM core_ledger ORDER BY invocation_id'
      )
      .all()
    const fingerprints = records.map((t) => {
      const s = t.orchestration
      assert.equal(s.status, 'completed')
      assert.ok(s.invocations.every((c: { id: string }) => rows.some((x) => x.invocation_id === c.id)))
      return [
        t.id,
        s.status,
        s.subjectHash,
        s.planVersion,
        s.approvals,
        s.invocations.map((c: { id: string }) => c.id),
        s.documents,
      ]
    })
    assert.equal(
      rows.length,
      records.reduce((n, t) => n + t.orchestration.invocations.length, 0)
    )
    return {
      tasks: records.length,
      calls: rows.length,
      tests: records.reduce(
        (n, t) =>
          n + t.orchestration.evidence.filter((e: { gateId: string }) => e.gateId === 'node_test').length,
        0
      ),
      hash: createHash('sha256')
        .update(JSON.stringify([fingerprints, rows]))
        .digest('hex'),
    }
  } finally {
    db.close()
  }
}
