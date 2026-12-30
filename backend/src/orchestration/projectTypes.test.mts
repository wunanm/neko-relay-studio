import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { required } from '../required.mts'
import { nativeBuildAccess } from './exploration.mts'
import { checkCandidate } from './projectChecks.mts'
import { projectGraph } from './projectGraph.mts'
import { taskFixture } from './sparseFixture.mts'
import { captureBaseline } from './workspace/baseline.mts'

const entry = 'src/view/entry.mts'
const head = "import { use } from '../impl.mts'\nexport const score = use({ count: 1 })"
const helpers = {
  'src/impl.mts': "export function use(row: import('./schema.mjs').Item) { return row.count }",
  'src/schema.d.mts': 'export type Item = { count: number }',
}
async function example(
  t: TestContext,
  extra = helpers as Record<string, string>,
  file = entry,
  original: string | null = head
) {
  const home = await mkdtemp(path.join(tmpdir(), 'neko-expanded-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = path.join(home, 'fixture')
  const pool = path.join(home, 'base')
  await mkdir(pool)
  const source = original === null ? {} : { [file]: original }
  for (const [name, body] of Object.entries({ ...extra, ...source })) {
    const dest = path.join(root, name)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, body)
  }
  const nativeBase = required(await captureBaseline(root, pool, {}), 'snapshot')
  const planHash = 'a'.repeat(64),
    workspaceIdentity = 'b'.repeat(64)
  const task = taskFixture({
    workspacePath: root,
    orchestration: {
      planHash,
      planVersion: 1,
      planning: {
        native: true,
        conversationExecution: true,
        projectTypes: true,
        reviewRoot: workspaceIdentity,
        forbiddenPaths: [] as string[],
        draftUnit: original === null,
      },
      approvals: [
        {
          gate: 'plan',
          status: 'approved',
          approvedBy: 'desktop',
          planHash,
          planVersion: 1,
          reviewedProjectTypes: true,
        },
      ],
      project: {
        workspaceIdentity,
        files: [file],
        source,
        references: [],
        baseline: { [file]: original === null ? null : createHash('sha256').update(original).digest('hex') },
        nativeBase,
      },
    },
  })
  const state = task.orchestration
  const run = (body: string, access = true) =>
    checkCandidate(
      { writeScope: [file] },
      { status: 'succeeded' },
      { [file]: body },
      task,
      undefined,
      undefined,
      { local: access ? nativeBuildAccess(home, state) : undefined }
    )
  return { run, state, root, home }
}
test('approved graph / cross-directory type imports use pinned originals and catch bad assignments', async (t) => {
  const { run, state, root } = await example(t)
  await writeFile(path.join(root, 'src/schema.d.mts'), 'export type Item = { count:string }')
  const before = structuredClone(state.project)
  const ok = await run(head)
  assert.equal(ok.targetChecks?.find((c) => c.kind === 'type')?.status, 'passed')
  const bad = await run(head.replace('1', "'wrong'"))
  assert.equal(bad.reason, 'TYPE_CHECK_FAILED')
  assert.doesNotMatch(JSON.stringify(bad.targetChecks), /schema|wrong|impl\.mts/)
  assert.deepEqual(state.project, before)
})
test('approved graph / a sibling planned in another node remains visible through a baseline import', async (t) => {
  const { run, state } = await example(t)
  const other = 'src/impl.mts'
  state.project.files.push(other)
  state.project.source[other] = helpers[other]
  state.project.baseline[other] = createHash('sha256').update(helpers[other]).digest('hex')
  const good = await run(head.replace('1', '2'))
  assert.equal(good.targetChecks?.find((c) => c.kind === 'type')?.status, 'passed')
  assert.equal((await run(head.replace('1', "'bad'"))).reason, 'TYPE_CHECK_FAILED')
  state.planning.forbiddenPaths = [other]
  assert.equal(
    (await run(head.replace('1', '2'))).targetChecks?.find((c) => c.kind === 'type')?.status,
    'partial'
  )
})
test('approved graph / stale or absent review cannot grant additional reads', async (t) => {
  const { run, state } = await example(t)
  assert.equal((await run(head, false)).reason, 'CHECK_UNAVAILABLE')
  state.planVersion++
  assert.equal((await run(head)).reason, 'CHECK_UNAVAILABLE')
  state.planVersion--
  state.approvals = []
  assert.equal((await run(head)).reason, 'CHECK_UNAVAILABLE')
  Object.assign(state.planning, { projectTypes: undefined })
  assert.equal((await run(head)).targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
})
test('approved graph / forbidden modules and draft-only paths cannot enter the closure', async (t) => {
  const { run, state } = await example(t, { ...helpers, 'src/another.mts': 'export const pin = 42' })
  state.planning.forbiddenPaths = ['src/schema.d.mts']
  assert.equal((await run(head)).targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
  state.planning.forbiddenPaths = []
  const changed = await run(`${head}\nexport {pin} from '../another.mts'`)
  assert.equal(changed.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
})
test('approved graph / a new test can use only its same-name implementation as a new root', async (t) => {
  const { run } = await example(
    t,
    { 'src/tool.mts': 'export const tool=(v:number)=>v', 'src/bystander.mts': 'export const x=true' },
    'src/tool.test.mts',
    null
  )
  const draft = "import {tool} from './tool.mts'\ntool(1)"
  assert.equal((await run(draft)).targetChecks?.find((c) => c.kind === 'type')?.status, 'passed')
  assert.equal((await run(draft.replace('1', "'bad'"))).reason, 'TYPE_CHECK_FAILED')
  assert.equal(
    (await run(`${draft}\nexport * from './bystander.mts'`)).targetChecks?.find((c) => c.kind === 'type')
      ?.status,
    'partial'
  )
})
test('approved graph / bundled JSX and Zod types have real contracts, without running imports', async (t) => {
  const text =
    "import type { ReactNode } from 'react'\nimport { Check } from 'lucide-react'\nimport * as z from 'zod/v4/mini'\nconst label: ReactNode=z.string().parse('ok')\nexport const icon=<Check size={16}>{label}</Check>\nthrow Error('not executed')"
  const { run } = await example(t, {}, 'src/Button.tsx', text)
  const good = await run(text)
  assert.equal(
    good.targetChecks?.find((c) => c.kind === 'type')?.status,
    'passed',
    JSON.stringify(good.targetChecks)
  )
  assert.equal((await run(text.replace('size={16}', 'size={false}'))).reason, 'TYPE_CHECK_FAILED')
})

test('approved graph / a forged original, changed approval binding or missing snapshot cannot authorize reads', async (t) => {
  const { state, run } = await example(t)
  state.planning.reviewRoot = 'c'.repeat(64)
  assert.equal((await run(head)).reason, 'CHECK_UNAVAILABLE')
  state.planning.reviewRoot = state.project.workspaceIdentity
  const fake = 'export const value = 42'
  state.project.source[entry] = fake
  state.project.baseline[entry] = createHash('sha256').update(fake).digest('hex')
  assert.equal((await run(fake)).reason, 'CHECK_UNAVAILABLE')
})
test('approved graph / cycles terminate and syntax alone can enable ambient Vite or local dependencies', async (t) => {
  const text = [
    "import '../one.mts'",
    "// import.meta.env; import '../bait.mts'",
    'export const text="import(\'../bait.mts\')"',
  ].join('\n')
  const { state, home } = await example(
    t,
    { 'src/one.mts': "export * from './view/entry.mts'", 'src/bait.mts': 'export const notAuthorized=true' },
    entry,
    text
  )
  const graph = await projectGraph(state, [entry], { [entry]: text }, nativeBuildAccess(home, state))
  assert.deepEqual([...graph.modules.keys()], ['src/one.mts'])
  assert(!graph.limited)
  assert(!graph.libraries.vite)
})
test('approved graph / import depth beyond 24 is reported as partial, never silently truncated', async (t) => {
  const step = (i: number) => `export * from './step${i}.mts'`
  const extra = Object.fromEntries(
    Array.from({ length: 26 }, (_, i) => [`src/view/step${i}.mts`, step(i + 1)])
  )
  const { state, home, run } = await example(t, extra, entry, step(0))
  const graph = await projectGraph(state, [entry], { [entry]: step(0) }, nativeBuildAccess(home, state))
  assert.equal(graph.modules.size, 24)
  assert(graph.limited)
  const removed = await run('export const ready=true')
  assert.equal(removed.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
})
test('approved graph / selection cannot hide a downstream regression in a statically imported consumer', async (t) => {
  const text = "import './consumer.mts'\nexport const price: number=0"
  const { run } = await example(
    t,
    { 'src/view/consumer.mts': "import {price} from './entry.mts'\nexport const current:number=price" },
    entry,
    text
  )
  const broken = await run(text.replace('number=0', "string='x'"))
  assert.equal(broken.reason, 'TYPE_CHECK_FAILED')
  assert.doesNotMatch(JSON.stringify(broken.targetChecks), /consumer|current/)
})
