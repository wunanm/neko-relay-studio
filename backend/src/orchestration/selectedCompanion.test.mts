import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import type { JobRecord } from '../contracts.mjs'
import { companionDigests } from './companionChecks.mts'
import { allowedConversationWrites } from './executionScope.mts'
import { hasTestApproval, hasTypeApproval } from './localReview.mts'
import { planDigest } from './planner.mts'
import { checkCandidate } from './projectChecks.mts'
import { bindLocalChecks, selectedTest, testDigest } from './selectedCompanion.mts'
import { taskFixture } from './sparseFixture.mts'
import { hash } from './taskDefinition.mts'

const subject = 'src/fee.mjs'
const original = 'export const y = 1'
const testPath = 'qa/checks/charge.spec.mjs'
const body = [
  "import {y} from '../../src/fee.mjs'",
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "test('charge',()=>assert.equal(y,2))",
].join('\n')

async function fixture(t: TestContext) {
  const workspacePath = await mkdtemp(path.join(tmpdir(), 'neko-scope-'))
  t.after(() => rm(workspacePath, { recursive: true, force: true, maxRetries: 3 }))
  const put = async (file: string, src: string) => {
    const dest = path.join(workspacePath, file)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, src)
  }
  await put(subject, original)
  await put(testPath, body)
  await put('src/fee.test.mjs', "throw Error('cannot fall back to sibling')")
  const task: JobRecord = taskFixture({
    workspacePath,
    orchestration: {
      project: {
        files: [subject],
        source: { [subject]: original },
        references: [],
        baseline: { [subject]: testDigest(original) },
      },
      planning: {
        files: [subject],
        references: [],
        conversationExecution: true,
        native: true,
        runCompanion: true,
      },
      policy: { approval: { plan: 'required', merge: 'required' } },
      approvals: [],
      documents: {},
      planVersion: 1,
    },
  })
  const state = task.orchestration
  const bind = (name = testPath) => bindLocalChecks(task, { companionTest: name, projectTypes: true }, {})
  const authorize = async (imports = false) => {
    if (imports) await bindLocalChecks(task, { companionTest: testPath, reviewCompanionImports: true }, {})
    else await bind()
    state.project.workspaceIdentity = state.planning.reviewRoot
    state.project.companions = await companionDigests(task, {})
    state.planHash = planDigest(state, hash)
    const stamp = state.planning.companionTest
    assert(stamp)
    state.approvals = [
      {
        gate: 'plan',
        decision: 'approve',
        status: 'approved',
        approvedBy: 'desktop',
        planVersion: 1,
        planHash: state.planHash,
        reviewedCompanion: structuredClone(stamp),
        reviewedProjectTypes: true,
      },
    ]
  }
  const check = (y = 2) =>
    checkCandidate(
      { writeScope: [subject] },
      { status: 'succeeded' },
      { [subject]: `export const y = ${y}` },
      task,
      undefined,
      undefined,
      { protectedPaths: [] }
    )
  return { task, state, put, bind, authorize, check }
}

test('selected test / exact user choice replaces automatic discovery and failures block delivery', async (t) => {
  const { task, state, authorize, check } = await fixture(t)
  await authorize()
  assert.deepEqual(state.project.companions, { [testPath]: testDigest(body) })
  const green = await check()
  assert.equal(green.status, 'succeeded')
  assert.equal(green.targetChecks?.find((c) => c.kind === 'companion')?.passedTests, 1)
  assert.equal((await check(3)).reason, 'TEST_FAILED')
  assert.equal(await readFile(path.join(task.workspacePath, subject), 'utf8'), original)
})

test('selected test / binding rejects generated, prohibited, aliased, protected and hard-linked tests', async (t) => {
  const { task, state, bind } = await fixture(t)
  for (const name of [
    '../outside.test.js',
    'C:/x.spec.js',
    'node_modules/price.test.js',
    'qa/./foo.test.js',
    '.env.spec.js',
    'qa/checks/charge*.mjs',
    'qa/absent.test.ts',
    subject,
  ]) {
    await assert.rejects(bind(name), { code: 'COMPANION_APPROVAL' })
  }
  state.planning.forbiddenPaths = ['QA/']
  await assert.rejects(bind(), { code: 'COMPANION_APPROVAL' })
  state.planning.forbiddenPaths = []
  state.planning.references = [testPath.toUpperCase()]
  await assert.rejects(bind(), { code: 'COMPANION_APPROVAL' })
  state.planning.references = []
  state.project.files.push(testPath)
  await assert.rejects(bind(), { code: 'COMPANION_APPROVAL' })
  state.project.files.pop()
  state.planning.runCompanion = false
  await assert.rejects(bind(), { code: 'COMPANION_APPROVAL' })
  state.planning.runCompanion = true
  await link(path.join(task.workspacePath, testPath), path.join(task.workspacePath, 'other.test.ts'))
  await assert.rejects(bind(), { code: 'COMPANION_APPROVAL' })
})

test('selected test / comments, dynamic imports, types, unrelated subjects and unstaged imports cannot expand approval', async (t) => {
  const { task, put, bind } = await fixture(t)
  for (const source of [
    "// import '../../src/fee.mjs'",
    "import('../../src/fee.mjs')",
    "import type { y } from '../../src/fee.mjs'",
    "import './other.mjs'",
    `${body}\nimport '../private.mjs'`,
    `${body}\nimport 'undisclosed-package'`,
  ]) {
    await put(testPath, source)
    await bind()
    await assert.rejects(companionDigests(task, {}), { code: 'COMPANION_SCOPE' })
  }
})

test('selected test / stale approval, missing review, workspace changes and test swaps are rejected before launch', async (t) => {
  const { task, state, put, authorize, check } = await fixture(t)
  await authorize()
  assert(hasTypeApproval(state))
  for (const alter of [
    (s: typeof state) => {
      s.planHash = 'bad'
    },
    (s: typeof state) => {
      s.planVersion++
    },
    (s: typeof state) => {
      s.approvals[0].approvedBy = 'desktop-launch'
    },
    (s: typeof state) => {
      s.approvals[0].status = 'rejected'
    },
    (s: typeof state) => {
      s.project.workspaceIdentity = 'bad'
    },
    (s: typeof state) => {
      s.approvals = []
    },
  ]) {
    const copy = structuredClone(task)
    alter(copy.orchestration)
    assert(!hasTypeApproval(copy.orchestration))
    await assert.rejects(selectedTest(copy, {}, true), { code: 'COMPANION_APPROVAL' })
  }
  const copy = structuredClone(task)
  delete copy.orchestration.approvals[0].reviewedCompanion
  await assert.rejects(selectedTest(copy, {}, true), { code: 'COMPANION_APPROVAL' })
  delete copy.orchestration.approvals[0].reviewedProjectTypes
  assert(!hasTypeApproval(copy.orchestration))
  const previous = state.planHash
  state.planning.projectTypes = undefined
  assert.notEqual(planDigest(state, hash), previous)
  state.planning.projectTypes = true
  const stamp = state.planning.companionTest
  assert(stamp)
  stamp.hash = '0'.repeat(64)
  assert.notEqual(planDigest(state, hash), previous)
  stamp.hash = testDigest(body)
  await put(testPath, `${body}\n// tampered`)
  assert.equal((await check()).reason, 'CHECK_UNAVAILABLE')
})

test('selected test / declared references are usable but model-created tests cannot enter the runner', async (t) => {
  const { state, put, authorize, check } = await fixture(t)
  const ref = 'src/existing.mjs'
  const source = 'export const count=2'
  state.project.references = [ref]
  state.project.source[ref] = source
  state.project.baseline[ref] = testDigest(source)
  state.planning.references = [ref]
  await put(testPath, `${body}\nimport {count} from '../../src/existing.mjs'\nassert.equal(y,count)`)
  await authorize()
  assert.equal((await check()).status, 'succeeded')
  state.project.source[ref] = "throw Error('wrong baseline')"
  assert.equal((await check()).reason, 'CHECK_UNAVAILABLE')
})

const extraPath = 'qa/support/values.mjs'
const dependency = 'export const expected = 2'
const extended = `${body}\nimport {expected} from '../support/values.mjs'\nassert.equal(y,expected)`
const checkImports = { companionTest: testPath, reviewCompanionImports: true }

test('test imports / local-only pinned modules run after review, with neither write nor prompt access', async (t) => {
  const { state, put, authorize, check, task } = await fixture(t)
  await put(extraPath, dependency)
  await put(testPath, extended)
  await authorize(true)
  const stamp = state.planning.companionTest
  assert.deepEqual(stamp?.modules, [{ path: extraPath, hash: testDigest(dependency) }])
  assert(hasTestApproval(state))
  assert.equal(allowedConversationWrites({ ...state.planning, files: [] }, [extraPath]), false)
  const passed = await check()
  assert.equal(passed.targetChecks?.find((c) => c.kind === 'companion')?.passedTests, 1)
  assert.deepEqual(Object.keys(state.project.source), [subject])
  assert.equal(JSON.stringify(task).includes(dependency), false)
  assert.equal((await check(3)).reason, 'TEST_FAILED')
  await put(extraPath, `${dependency}\n// newer version`)
  await assert.rejects(companionDigests(task, {}), { code: 'WORKSPACE_CHANGED' })
  assert.equal((await check()).reason, 'CHECK_UNAVAILABLE')
})

test('test imports / an old stamp, different list, hash, or plan cannot grant module execution', async (t) => {
  const { state, put, authorize, check } = await fixture(t)
  await put(extraPath, dependency)
  await put(testPath, extended)
  await authorize(true)
  const stamp = state.approvals[0].reviewedCompanion
  assert(stamp?.modules?.length)
  const approved = stamp.modules
  const plan = planDigest(state, hash)
  for (const modules of [
    undefined,
    [],
    [{ path: 'alias.mjs', hash: approved[0].hash }],
    [{ path: extraPath, hash: '1'.repeat(64) }],
    [...approved, ...approved],
  ]) {
    stamp.modules = modules
    assert(!hasTestApproval(state))
    assert.equal((await check()).reason, 'CHECK_UNAVAILABLE')
  }
  stamp.modules = approved
  assert(hasTestApproval(state))
  delete state.planning.companionTest?.modules
  assert.notEqual(planDigest(state, hash), plan)
  assert(!hasTestApproval(state))
})

test('test imports / protected, forbidden, ambiguous, generated and transitive dependencies fail closed', async (t) => {
  const { task, state, put } = await fixture(t)
  const bind = () => bindLocalChecks(task, checkImports, {})
  await put(extraPath, dependency)
  await put(testPath, extended)
  state.planning.forbiddenPaths = ['QA/support/']
  await assert.rejects(bind(), { code: 'COMPANION_SCOPE' })
  state.planning.forbiddenPaths = []
  state.planning.files = []
  await assert.rejects(bind(), { code: 'COMPANION_SCOPE' })
  state.planning.files = [subject]
  for (const name of [
    '../.env.mjs',
    '../../node_modules/x.mjs',
    'pkg',
    './a.test.mjs',
    '../../../outside.mjs',
    '../support/../support/values.mjs',
  ]) {
    await put(testPath, `${body}\nimport '${name}'`)
    await assert.rejects(bind(), { code: 'COMPANION_SCOPE' })
  }
  await put(testPath, extended)
  for (const hidden of [
    "import './next.mjs'",
    "export * from './next.mjs'",
    "const later = () => import('./next.mjs')",
    "const dep = require('./next.mjs')",
  ]) {
    await put(extraPath, `${dependency}\n${hidden}`)
    await assert.rejects(bind(), { code: 'COMPANION_SCOPE' })
  }
  await put(extraPath, dependency)
  await link(path.join(task.workspacePath, extraPath), path.join(task.workspacePath, 'other.mjs'))
  await assert.rejects(bind(), { code: 'COMPANION_SCOPE' })
})

test('test imports / bounded reads, unique paths and direct static imports only', async (t) => {
  const { task, put } = await fixture(t)
  const bind = () => bindLocalChecks(task, checkImports, {})
  const statements = []
  for (let i = 0; i < 9; i++) {
    await put(`qa/support/m${i}.mjs`, dependency)
    statements.push(`import '../support/m${i}.mjs'`)
  }
  await put(testPath, [body, ...statements].join('\n'))
  await assert.rejects(bind(), { code: 'COMPANION_SCOPE' })
  const big = `// ${'x'.repeat(190 * 1024)}`
  for (let i = 0; i < 3; i++) await put(`qa/support/m${i}.mjs`, big)
  await put(testPath, [body, ...statements.slice(0, 3)].join('\n'))
  await assert.rejects(bind(), { code: 'COMPANION_SCOPE' })
  for (const extra of ["import('../support/m4.mjs')", "require('../support/' + 'm4.mjs')"]) {
    await put(testPath, `${body}\n${extra}`)
    await assert.rejects(bind(), { code: 'COMPANION_SCOPE' })
  }
  await put(testPath, [body, statements[4], statements[4], "// import '../support/m1.mjs'"].join('\n'))
  await bind()
  assert.equal(task.orchestration.planning.companionTest?.modules?.length, 1)
})
