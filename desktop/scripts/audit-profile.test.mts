import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { installTaskStorage, packTask } from '../../backend/src/orchestration/taskStorage.mjs'
import { auditProfile } from './audit-profile.mjs'

test('audit results survive task storage migration and reject incomplete events, invocations and file objects', () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'neko-audit-format-'))
  const data = path.join(profile, 'data')
  mkdirSync(data)
  const db = new DatabaseSync(path.join(data, 'orchestration.sqlite'))
  try {
    db.exec(
      'CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT NOT NULL);CREATE TABLE core_ledger(invocation_id TEXT,input_tokens INTEGER,output_tokens INTEGER,phase TEXT);'
    )
    const task = {
      id: 'job',
      orchestration: {
        status: 'completed',
        subjectHash: 'snapshot',
        planVersion: 2,
        approvals: [{ gate: 'plan' }],
        invocations: [{ id: 'call', status: 'succeeded', usage: { input: 5, output: 1 } }],
        events: [{ kind: 'completed', seq: 1 }],
        evidence: [{ gateId: 'node_test' }],
        documents: { 'src/app.js': 'hello'.repeat(256) },
        attempts: [{ id: 'attempt', files: { 'src/app.js': 'hello'.repeat(256) } }],
      },
    }
    db.prepare('INSERT INTO core_tasks VALUES(?,?)').run(task.id, JSON.stringify(task))
    db.prepare('INSERT INTO core_ledger VALUES(?,?,?,?)').run('call', 5, 1, 'usage_recorded')
    const legacy = auditProfile(profile)
    assert.equal(legacy.tests, 1)
    installTaskStorage(db)
    db.prepare('UPDATE core_tasks SET body=? WHERE id=?').run(
      packTask(db, task as Parameters<typeof packTask>[1]),
      task.id
    )
    assert.deepEqual(auditProfile(profile), legacy)
    for (const table of ['core_events', 'core_invocation_history', 'core_task_objects']) {
      db.exec(`DELETE FROM ${table}`)
      assert.throws(
        () => auditProfile(profile),
        /任务事件缺失|模型调用记录不完整|任务文件内容校验失败|任务分段内容校验失败/
      )
      db.prepare('UPDATE core_tasks SET body=? WHERE id=?').run(
        packTask(db, task as Parameters<typeof packTask>[1]),
        task.id
      )
      assert.deepEqual(auditProfile(profile), legacy)
    }
  } finally {
    db.close()
    rmSync(profile, { recursive: true, force: true, maxRetries: 4 })
  }
})
