import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { executionProgress as progressSchema } from '../../../packages/protocol/responses.mts'
import type { JobRecord } from '../contracts.mjs'
import { executionProgress } from './executionProgress.mts'
import { checkCandidate, testCandidate } from './project.mts'
import { companionDigests, type TargetCheck } from './targetedChecks.mts'

const file = 'sample.mjs'
const companion = 'sample.test.mjs'
const before = 'export const x = 1'
const after = 'export const x = 2'
const mixed = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import {x} from './sample.mjs'",
  "test.skip('skipped',()=>assert.equal(x,3))",
  "test.todo('later')",
  "test('ran',()=>assert.equal(x,2))",
]
async function sample(t: TestContext, lines: string[]) {
  const workspacePath = await mkdtemp(path.join(tmpdir(), 'neko-receipts-'))
  t.after(() => rm(workspacePath, { recursive: true, force: true }))
  const body = lines.join('\n')
  await writeFile(path.join(workspacePath, file), before)
  await writeFile(path.join(workspacePath, companion), body)
  const task = {
    workspacePath,
    orchestration: {
      project: { files: [file], source: { [file]: before }, baseline: {} },
      documents: {},
      planning: { conversationExecution: true, runCompanion: true, files: [file] },
      policy: { approval: { merge: 'required' } },
    },
  } as unknown as JobRecord
  const state = task.orchestration
  state.project.companions = await companionDigests(task, {})
  const result = await checkCandidate(
    { writeScope: [file] },
    { status: 'succeeded' },
    { [file]: after },
    task,
    undefined,
    undefined,
    { protectedPaths: [] }
  )
  const report = result.targetChecks?.find((c) => c.kind === 'companion')
  assert(report)
  return { result, report, state, body }
}

function projectReport(targetChecks: TargetCheck[], currentAttemptId?: string, planVersion = 1) {
  const record = {
    id: 'demo',
    updatedAt: 'now',
    orchestration: {
      planning: { conversationExecution: true, files: [file] },
      status: 'queued',
      policy: { budgets: { maxCalls: 4 } },
      planVersion,
      plan: { nodes: [{ id: 'write', role: 'developer', writeScope: [file] }] },
      invocations: [],
      nodeStates: { write: { status: currentAttemptId ? 'succeeded' : 'pending', currentAttemptId } },
      attempts: [
        { id: 'accepted', planVersion: 1, nodeId: 'write', targetChecks },
        {
          id: 'rejected',
          planVersion: 1,
          nodeId: 'write',
          targetChecks: [{ kind: 'syntax', file, passed: false }],
        },
      ],
    },
  } as unknown as JobRecord
  return progressSchema.parse(executionProgress(record)).targeted
}

test('TAP totals keep skip and todo out of the companion pass count and card', async (t) => {
  const { state, report, result, body } = await sample(t, mixed)
  assert.equal(result.status, 'succeeded')
  assert.equal(report.status, 'partial')
  assert.equal(report.passed, false)
  const checked = projectReport([report], 'accepted')?.[0]
  assert(checked)
  assert.deepEqual([checked.passedTests, checked.tests, checked.skipped, checked.todo], [1, 3, 1, 1])
  const { result: receipt } = await testCandidate({
    ...state,
    documents: { [file]: after },
    project: {
      ...state.project,
      test: companion,
      source: { ...state.project.source, [companion]: body },
      baseline: { ...state.project.companions },
    },
  })
  assert('observed' in receipt)
  assert.deepEqual(
    receipt.observed?.map((c) => c.status),
    ['skipped', 'todo', 'passed']
  )
  assert.deepEqual([receipt.passed, receipt.tests, receipt.skipped, receipt.todo], [1, 3, 1, 1])
})
test('a companion with no executed tests cannot pass as a partial success', async (t) => {
  const { result, report } = await sample(t, mixed.slice(0, -1))
  assert.equal(result.status, 'failed')
  assert.equal(result.reason, 'TEST_FAILED')
  assert.equal(report.status, 'failed')
  assert.equal(report.passedTests, 0)
  assert.equal(report.tests, 2)
})
test('only the selected attempt from the active plan can supply card evidence', () => {
  const checks: TargetCheck[] = [{ file, kind: 'syntax', status: 'passed', passed: true }]
  assert.equal(projectReport(checks), undefined)
  assert.equal(projectReport(checks, 'accepted', 2), undefined)
  assert.equal(projectReport(checks, 'missing'), undefined)
  assert.equal(projectReport(checks, 'accepted')?.[0].passed, true)
  assert.equal(projectReport(checks, 'rejected')?.[0].passed, false)
})

test('Vue prop types outside the snapshot remain unavailable while invalid syntax still fails', async () => {
  const vue = 'Profile.vue'
  const request = {
    orchestration: { planning: { conversationExecution: true }, project: {} },
  } as unknown as JobRecord
  const check = (contents: string) =>
    checkCandidate({ writeScope: [vue] }, { status: 'succeeded' }, { [vue]: contents }, request)
  const script = (source: string) => `<script setup lang="ts">${source}</script>`
  const props = 'import type { Person } from "./types"; defineProps<Person>()'
  const missing = await check(script(props))
  assert.equal(missing.status, 'failed')
  assert.equal(missing.reason, 'CHECK_UNAVAILABLE')
  assert.equal(missing.targetChecks?.at(-1)?.status, 'unavailable')
  assert.match(missing.targetChecks?.at(-1)?.detail ?? '', /外部类型声明/)
  const valid = await check(script('interface Person {name:string}; defineProps<Person>()'))
  assert.equal(valid.status, 'succeeded')
  for (const invalid of [
    script(`${props}; const =`),
    `<template><div></template>${script(props)}`,
    script('const = "No fs option provided"'),
  ]) {
    const outcome = await check(invalid)
    assert.equal(outcome.reason, 'INVALID_SYNTAX')
    assert.equal(outcome.targetChecks?.at(-1)?.status, 'failed')
  }
})
