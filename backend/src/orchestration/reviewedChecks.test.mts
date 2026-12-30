import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { JobRecord } from '../contracts.mjs'
import { checkCandidate } from './projectChecks.mts'
import type { LocalReview } from './reviewedChecks.mts'

const file = 'src/price.mjs'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const before = 'export const price = 1'
const after = 'export const price = 2'
function record() {
  return {
    id: 'trial',
    command: 'update price',
    workspacePath: 'example',
    orchestration: {
      planVersion: 1,
      planHash: sha('plan'),
      approvals: [{ gate: 'plan', status: 'approved', planHash: sha('plan'), planVersion: 1 }],
      project: {
        workspaceIdentity: 'root',
        nativeBase: { baselineHash: sha('base') },
        files: [file],
        source: { [file]: before },
        baseline: { [file]: sha(before) },
      },
      documents: {},
      planning: { native: true, conversationExecution: true, files: [file] },
      policy: { approval: { merge: 'required' } },
    },
  } as unknown as JobRecord
}
const grant = (subject: string) => ({ subject, file, reviewHash: sha('review'), testHash: sha('test') })
const run = (review?: LocalReview, task = record()) =>
  checkCandidate(
    { writeScope: [file] },
    { status: 'succeeded' },
    { [file]: after },
    task,
    undefined,
    undefined,
    { review }
  )
test('host review is optional and a new candidate never inherits permission', async () => {
  const plain = await run()
  assert.equal(plain.status, 'succeeded')
  assert(!plain.targetChecks?.some((c) => c.kind === 'companion'))
  let started = 0
  const result = await run({
    authorize: async () => grant(sha('older content')),
    execute: async () => {
      started++
      throw Error('unreachable')
    },
  })
  assert.equal(started, 0)
  assert.equal(result.status, 'failed')
})
test('reviewed test must run and include a positive complete receipt for these exact bytes', async () => {
  const result = await run({
    authorize: async ({ subject }) => grant(subject),
    execute: async (approval) => ({
      ...approval,
      receiptHash: sha('results'),
      status: 'passed',
      tests: 2,
      passedTests: 2,
      skipped: 0,
      todo: 0,
    }),
  })
  assert.equal(result.status, 'succeeded')
  const row = result.targetChecks?.find((c) => c.kind === 'companion')
  assert.equal(row?.tests, 2)
  assert.equal(row?.contentHash, sha(after))
  assert.equal(row?.passed, true)
})
test('a stale, skipped, empty or failing result cannot pass', async () => {
  for (const invalid of [
    { subject: sha('stale') },
    { tests: 0, passedTests: 0 },
    { passedTests: 0 },
    { status: 'failed' as const },
    { testHash: sha('other') },
    { skipped: 1 },
    { todo: 1 },
  ]) {
    const result = await run({
      authorize: async ({ subject }) => grant(subject),
      execute: async (approval) => ({
        ...approval,
        receiptHash: sha('output'),
        status: 'passed',
        tests: 1,
        passedTests: 1,
        skipped: 0,
        todo: 0,
        ...invalid,
      }),
    })
    assert.equal(result.status, 'failed')
  }
})
test('a changed plan invalidates pending review before execution', async () => {
  const task = record()
  let ran = false
  const result = await run(
    {
      authorize: async ({ subject }) => {
        task.orchestration.planVersion++
        return grant(subject)
      },
      execute: async () => {
        ran = true
        throw Error('unexpected')
      },
    },
    task
  )
  assert(!ran)
  assert.equal(result.status, 'failed')
})

test('opt-in static review follows only the authorized snapshot, not a member-supplied path', async () => {
  const task = record()
  const s = task.orchestration
  const entry = 'src/price.ts'
  const original = "import { base } from './shared/rates.ts'\nexport const price = base + 1"
  Object.assign(s.project, {
    files: [entry],
    source: { [entry]: original },
    baseline: { [entry]: sha(original) },
  })
  s.planning.files = [entry]
  let reads = 0
  const local = {
    matchesInput: async (name: string, hash: string | null) => name === entry && hash === sha(original),
    read: async (name: string) => {
      if (name !== 'src/shared/rates.ts') return
      reads++
      return "export const base = 42;throw Error('do not execute')"
    },
  }
  const check = async (allow: boolean) =>
    checkCandidate(
      { writeScope: [entry] },
      { status: 'succeeded' },
      { [entry]: original.replace('+ 1', '+ 2') },
      task,
      undefined,
      undefined,
      {
        local,
        staticReview: async ({ subject }) => (allow ? subject : sha('other')),
      }
    )
  const denied = await check(false)
  assert(!denied.targetChecks?.some((c) => c.kind === 'type' && c.passed && !c.partial))
  assert.equal(reads, 0)
  const good = await check(true)
  assert.equal(good.targetChecks?.find((c) => c.kind === 'type')?.status, 'passed')
  assert.equal(reads, 1)
  assert(!s.planning.projectTypes)
})
