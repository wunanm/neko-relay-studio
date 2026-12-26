import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

for (const scenario of ['received', 'unknown', 'external', 'tool', 'integrator'])
  test(`native merge / abrupt process exit before validation · ${scenario}`, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'merge-crash-')),
      site = path.join(dir, 'site')
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
    await mkdir(site)
    const original = 'export const a=0;\nexport const b=0;\n'
    await writeFile(path.join(site, 'pair.mjs'), original)
    await writeFile(
      path.join(site, 'sum.test.mjs'),
      "import test from 'node:test';import assert from 'node:assert/strict';import {sum} from './main.mjs';test('main.mjs',()=>assert.equal(sum,10))"
    )
    const run = (phase: string) =>
      promisify(execFile)(
        process.execPath,
        [path.join(import.meta.dirname, 'mergeCrash.fixture.mjs'), dir, phase, scenario],
        { windowsHide: true, timeout: 60000, env: { ...process.env, NODE_TEST_CONTEXT: undefined } }
      )
    await assert.rejects(run('start'), { code: scenario === 'unknown' ? 74 : 73 })
    if (scenario === 'external') await writeFile(path.join(site, 'unrelated.txt'), 'user edit')
    await run('resume')
    const report = JSON.parse(await readFile(path.join(dir, 'out.json'), 'utf8'))
    const calls = (await readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n').sort()
    assert.equal(await readFile(path.join(site, 'pair.mjs'), 'utf8'), original)
    if (scenario === 'tool') {
      assert.equal(report.status, 'awaiting_merge_approval', JSON.stringify(report))
      assert.equal(report.checks, 'passed')
      assert.deepEqual(calls, ['join', 'left', 'right', 'right'])
      assert.equal(
        report.decisions.find((d: { kind: string }) => d.kind === 'toolContinuation').nodeId,
        'work2'
      )
      assert.deepEqual(
        report.calls.filter(([n]: [string]) => n === 'work2'),
        [
          ['work2', 'succeeded', 37],
          ['work2', 'succeeded', 41],
        ]
      )
    } else if (scenario === 'integrator') {
      assert.equal(report.status, 'awaiting_merge_approval', JSON.stringify(report))
      assert.equal(report.checks, 'passed')
      assert.deepEqual(calls, ['join', 'left', 'right'])
      assert.equal(
        report.decisions.find((d: { kind: string }) => d.kind === 'localValidation').nodeId,
        'work3'
      )
      assert.deepEqual(
        report.decisions
          .find((d: { kind: string }) => d.kind === 'recovery')
          .kept.filter((n: string) => n.startsWith('work'))
          .sort(),
        ['work1', 'work2', 'work3']
      )
    } else if (scenario === 'received') {
      assert.equal(report.status, 'awaiting_merge_approval', JSON.stringify(report))
      assert.equal(report.checks, 'passed')
      assert.deepEqual(calls, ['join', 'left', 'right'])
      assert.equal(
        report.decisions.find((d: { kind: string }) => d.kind === 'localValidation').nodeId,
        'work2'
      )
      assert.deepEqual(
        report.decisions
          .find((d: { kind: string }) => d.kind === 'recovery')
          .kept.filter((n: string) => n.startsWith('work'))
          .sort(),
        ['work1', 'work2']
      )
      assert.deepEqual(
        report.calls.filter(([n]: [string]) => n === 'work2'),
        [['work2', 'succeeded', 19]]
      )
    } else {
      assert.equal(report.status, 'blocked')
      assert.equal(report.reason, scenario === 'unknown' ? 'EXTERNAL_OUTCOME_UNKNOWN' : 'WORKSPACE_CHANGED')
      assert.deepEqual(calls, ['left', 'right'])
    }
  })
