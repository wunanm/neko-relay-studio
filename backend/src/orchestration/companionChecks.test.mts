import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import type { JobRecord } from '../contracts.mjs'
import { companionDigests } from './companionChecks.mts'
import { checkCandidate } from './projectChecks.mts'

const file = 'src/price.mjs'
const testFile = 'src/price.test.mjs'
const mixed = 'src/price.spec.ts'
const before = 'export const price = 1'
const after = 'export const price = 2'
const source = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { price } from './price.mjs'",
  "test('uses current proposal',()=>assert.equal(price,2))",
].join('\n')

async function fixture(t: TestContext, tests: Record<string, string>) {
  const workspacePath = await mkdtemp(path.join(tmpdir(), 'neko-companions-'))
  t.after(() => rm(workspacePath, { recursive: true, force: true }))
  for (const [name, text] of Object.entries({ [file]: before, ...tests })) {
    const full = path.join(workspacePath, name)
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, text)
  }
  const task = {
    workspacePath,
    orchestration: {
      project: { files: [file], source: { [file]: before }, references: [], baseline: {} },
      documents: {},
      planning: { conversationExecution: true, runCompanion: true, files: [file] },
      policy: { approval: { merge: 'required' } },
    },
  } as unknown as JobRecord
  const state = task.orchestration
  const snapshot = async () => {
    state.project.companions = await companionDigests(task, {})
    return Object.keys(state.project.companions ?? {})
  }
  const run = async (extra: Record<string, string> = {}) => {
    const outputs = { [file]: after, ...extra }
    const result = await checkCandidate(
      { writeScope: Object.keys(outputs) },
      { status: 'succeeded' },
      outputs,
      task,
      undefined,
      undefined,
      { protectedPaths: [] }
    )
    assert.equal(await readFile(path.join(workspacePath, file), 'utf8'), before)
    const check = result.targetChecks?.find((c) => c.kind === 'companion' && c.file === file)
    return { result, check }
  }
  return { state, workspacePath, snapshot, run }
}

test('approved sibling with an explicit import may use another Node extension', async (t) => {
  const { snapshot, run, state } = await fixture(t, { [mixed]: source })
  assert.deepEqual(await snapshot(), [mixed])
  assert.deepEqual(Object.keys(state.project.source), [file])
  const { check } = await run()
  assert.equal(check?.status, 'passed')
  assert.equal(check?.tests, 1)
  assert.equal(check?.passedTests, 1)
})

test('different extensions require one clear, same-directory runtime import', async (t) => {
  const { snapshot, state, run } = await fixture(t, {
    [mixed]: "// import './price.mjs'\nimport type { price } from './price.mjs'",
    'src/price.test.ts': 'const x = "import \'./price.mjs\'"',
    'src/price.test.cjs': "if (false) require('./price.mjs')",
    'tests/price.test.mjs': source,
    'src/smoke.test.mjs': source,
  })
  assert.deepEqual(await snapshot(), [])
  const { check } = await run()
  assert.equal(check?.status, 'skipped')
  assert.match(check?.detail ?? '', /同目录同名/)
  state.planning.runCompanion = false
  assert.equal((await run()).check, undefined)
})

test('ambiguous mixed-extension matches are not automatically chosen', async (t) => {
  const { snapshot } = await fixture(t, { [mixed]: source, 'src/price.test.mts': source })
  assert.deepEqual(await snapshot(), [])
})

test('ambiguous sibling test and spec files of the same extension need an explicit choice', async (t) => {
  const { snapshot, run } = await fixture(t, { [testFile]: source, 'src/price.spec.mjs': source })
  assert.deepEqual(await snapshot(), [])
  const { check } = await run()
  assert.equal(check?.status, 'skipped')
})

test('read-only references, forbidden paths and outputs are not executable tests', async (t) => {
  const { snapshot, state } = await fixture(t, { [testFile]: source, [mixed]: source })
  state.planning.references = [testFile]
  state.planning.forbiddenPaths = [mixed]
  assert.deepEqual(await snapshot(), [])
  state.planning.references = []
  state.project.files.push(testFile)
  assert.deepEqual(await snapshot(), [])
})

test('a passing but unrelated test cannot endorse a proposal', async (t) => {
  const { snapshot, run } = await fixture(t, {
    [testFile]: "import test from 'node:test'\ntest('unrelated',()=>{})",
  })
  await snapshot()
  const { check } = await run()
  assert.equal(check?.passed, false)
  assert.match(check?.detail ?? '', /未加载/)
})

test('TAP-looking output without a test runner cannot produce a passing receipt', async (t) => {
  const { snapshot, run } = await fixture(t, {
    [testFile]: "import './price.mjs'\nconsole.log('# tests 1\\n# pass 1\\n# fail 0\\n# cancelled 0')",
  })
  await snapshot()
  const { check } = await run()
  assert.equal(check?.passed, false)
})

test('a changed snapshot cannot substitute a different test at execution time', async (t) => {
  const { snapshot, workspacePath, run } = await fixture(t, { [testFile]: source })
  assert.deepEqual(await snapshot(), [testFile])
  await writeFile(path.join(workspacePath, testFile), `${source}\n// modified`)
  const { result, check } = await run()
  assert.equal(result.status, 'failed')
  assert.equal(check?.status, 'failed')
  assert.match(check?.detail ?? '', /测试文件/)
})

test('an approved test cannot import another model-authored test by path', async (t) => {
  const { state, snapshot, run } = await fixture(t, {
    [testFile]: `${source}\nimport './draft.test.mjs'`,
  })
  const extra = 'src/draft.test.mjs'
  state.project.files.push(extra)
  state.planning.files.push(extra)
  assert.deepEqual(await snapshot(), [testFile])
  const { check } = await run({ [extra]: 'export const copied = true' })
  assert.equal(check?.passed, false)
})

test('An existing companion uses the actual changed module, with networking still denied', async (t) => {
  const { state, workspacePath, snapshot, run } = await fixture(t, {
    [testFile]: `${source}\ntest('offline',()=>assert.throws(()=>fetch(),{code:'NETWORK_BLOCKED'}))`,
  })
  assert.equal((await snapshot()).length, 1)
  const { check } = await run()
  assert.equal(check?.passed, true)
  assert.equal(check?.tests, 2)
  state.project.companions = {}
  await writeFile(path.join(workspacePath, testFile), source)
  assert.equal((await run()).check?.status, 'skipped')
})

test('same-stem ESM and CommonJS modules keep their own companions', async (t) => {
  const other = 'src/price.cjs'
  const otherTest = 'src/price.spec.cjs'
  const original = 'exports.price = 1'
  const { state, snapshot, run } = await fixture(t, {
    [testFile]: source,
    [other]: original,
    [otherTest]: [
      "const test=require('node:test')",
      "const assert=require('node:assert/strict')",
      "const {price}=require('./price.cjs')",
      "test('CJS',()=>assert.equal(price,5))",
    ].join('\n'),
  })
  state.project.files.push(other)
  state.project.source[other] = original
  state.planning.files.push(other)
  assert.deepEqual(await snapshot(), [testFile, otherTest])
  const { result } = await run({ [other]: 'exports.price = 5' })
  const checked = result.targetChecks?.filter((row) => row.kind === 'companion')
  assert.deepEqual(
    checked?.map((row) => [row.file, row.status, row.tests]),
    [
      [file, 'passed', 1],
      [other, 'passed', 1],
    ]
  )
})

test('a generated suite never replaces the approved sibling', async (t) => {
  const { snapshot, state, run } = await fixture(t, { [testFile]: source })
  await snapshot()
  state.project.suite = { hash: 'draft', cases: [], source: "throw Error('unapproved')" }
  state.documents[testFile] = "throw Error('changed')"
  assert.equal((await run()).check?.status, 'passed')
})

test('the static plan and the receipt both require a live execution grant', async (t) => {
  const { state, snapshot, run } = await fixture(t, { [testFile]: source })
  state.planning.runCompanion = false
  assert.deepEqual(await snapshot(), [])
  state.planning.runCompanion = true
  assert.equal((await run()).check?.status, 'skipped')
  assert.deepEqual(await snapshot(), [testFile])
  state.planning.runCompanion = false
  assert.equal((await run()).check, undefined)
})

test('automated execution cannot accept partially skipped companion tests', async (t) => {
  const { snapshot, run, state } = await fixture(t, {
    [testFile]: `${source}\ntest.skip('skipped',()=>{})`,
  })
  await snapshot()
  state.policy.automation = { maxReworks: 0, autoDeliver: false }
  const { check, result } = await run()
  assert.equal(result.status, 'failed')
  assert.equal(check?.status, 'failed')
  assert.equal(check?.passedTests, 1)
  assert.equal(check?.skipped, 1)
})
