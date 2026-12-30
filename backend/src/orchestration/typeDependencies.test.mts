import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { required } from '../required.mts'
import { nativeBuildAccess } from './exploration.mts'
import { checkCandidate } from './projectChecks.mts'
import { taskFixture } from './sparseFixture.mts'
import { typeDeclarations } from './typeDependencies.mts'
import { captureBaseline } from './workspace/baseline.mts'

const file = 'src/sub/header.test.mts'
const ref = 'src/sub/header.mts'
const declaration = 'src/contracts.d.mts'
const contract = 'export interface RecordView { updatedAt: string }'
const header = [
  "import type { RecordView } from '../contracts.mjs'",
  "export function render(row: Pick<RecordView, 'updatedAt'>) { return row.updatedAt }",
].join('\n')
const draft = "import { render } from './header.mts'\nrender({updatedAt:1})"
const sha = (body: string) => createHash('sha256').update(body).digest('hex')

async function fixture(
  t: TestContext,
  body = header,
  extra: Record<string, string> = {},
  prepare?: (root: string) => Promise<void>
) {
  const home = await mkdtemp(path.join(tmpdir(), 'neko-types-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = path.join(home, 'project')
  const pool = path.join(home, 'base')
  await mkdir(pool)
  for (const [name, text] of Object.entries({ [ref]: body, [declaration]: contract, ...extra })) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await writeFile(path.join(root, name), text)
  }
  await prepare?.(root)
  const protectedPaths = [path.join(root, 'src/filtered.d.mts')]
  const nativeBase = required(await captureBaseline(root, pool, { protectedPaths }), 'snapshot')
  const task = taskFixture({
    workspacePath: root,
    orchestration: {
      planning: {
        native: true,
        conversationExecution: true,
        draftUnit: true,
        forbiddenPaths: [] as string[],
      },
      project: {
        files: [file],
        references: [ref],
        source: { [ref]: body },
        baseline: { [ref]: sha(body), [file]: null },
        nativeBase,
      },
    },
  })
  const inspect = (text: string, name = file) =>
    checkCandidate(
      { writeScope: [name] },
      { status: 'succeeded' },
      { [name]: text },
      task,
      undefined,
      undefined,
      { local: nativeBuildAccess(home, task.orchestration) }
    )
  return { inspect, task, root, home }
}

test('targeted types / approved relative declaration catches a bad field in a Node test', async (t) => {
  const { inspect, task, root } = await fixture(t)
  const before = structuredClone(task.orchestration.project)
  await writeFile(path.join(root, declaration), contract.replace('string', 'number'))
  const bad = await inspect(`import { test } from 'node:test'; void test\n${draft}`)
  assert.equal(bad.reason, 'TYPE_CHECK_FAILED')
  const issue = bad.targetChecks?.find((c) => c.kind === 'type')
  assert.equal(issue?.file, file)
  assert.match(issue?.detail ?? '', /^TS2322 \(3,9\)/)
  assert.doesNotMatch(JSON.stringify(bad), /RecordView|contracts\.d\.mts/)
  const fixed = draft.replace('updatedAt:1', "updatedAt:'yesterday'")
  const good = await inspect(fixed)
  assert.equal(good.status, 'succeeded')
  assert.equal(good.targetChecks?.find((c) => c.kind === 'type')?.status, 'passed')
  const partial = await inspect(`import { test } from 'missing-test-package'\nvoid test\n${fixed}`)
  assert.equal(partial.status, 'succeeded')
  assert.equal(partial.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
  assert.deepEqual(task.orchestration.project, before)
})

test('targeted types / existing source and its comparison compile use the same declarations', async (t) => {
  const previous = `${header}\nimport { test } from 'missing-test-package'\ntest('field', () => render({updatedAt:1}))`
  const { task, inspect } = await fixture(t, previous)
  const { project } = task.orchestration
  project.files = [ref]
  project.references = []
  const unchanged = await inspect(`// new comment\n${previous}`, ref)
  const report = unchanged.targetChecks?.find((item) => item.kind === 'type')
  assert.equal(report?.status, 'partial')
  assert.match(report?.detail ?? '', /原始快照/)
  const changed = await inspect(previous.replace('updatedAt:1', 'updatedAt:2'), ref)
  assert.equal(changed.reason, 'TYPE_CHECK_FAILED')
  assert.match(changed.targetChecks?.find((c) => c.kind === 'type')?.detail ?? '', /^TS2322/)
})

test('targeted types / unchanged sibling diagnostics do not block comparison of the actual edit', async (t) => {
  const original = "import { render } from './renderer.mts'\nexport const output = render({ updatedAt: 1 })"
  const { task, inspect } = await fixture(t, original, {
    'src/sub/renderer.mts': [
      "export type { Settings } from './unavailable.mts'",
      'export function render(row: { updatedAt: string }) { return row.updatedAt }',
    ].join('\n'),
  })
  task.orchestration.project.files = [ref]
  task.orchestration.project.references = []
  const unchanged = await inspect(`// comment\n${original}`, ref)
  const report = unchanged.targetChecks?.find((item) => item.kind === 'type')
  assert.equal(report?.status, 'partial')
  assert.match(report?.detail ?? '', /原始快照/)
  const changed = await inspect(original.replace('updatedAt: 1', 'updatedAt: 2'), ref)
  assert.equal(changed.reason, 'TYPE_CHECK_FAILED')
  assert.match(changed.targetChecks?.find((c) => c.kind === 'type')?.detail ?? '', /^TS2322/)
})

test('targeted types / stable missing imports with multiple edits keep unrelated errors partial only', async (t) => {
  const original = [
    "import type { A } from './unavailable'",
    'export type RecordView = A',
    "export const code: number = 'old'",
    "export const title = 'before'",
  ].join('\n')
  const { task, inspect } = await fixture(t, original)
  task.orchestration.project.files = [ref]
  task.orchestration.project.references = []
  const changed = original.replace('{ A }', '{ A, B }').replace('View = A', 'View = A | B')
  const variants = [changed.replace('before', 'after'), changed.replace('{ A, B }', '{\n  A, B,\n}')]
  for (const source of variants) {
    const result = await inspect(source, ref)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.targetChecks?.find((check) => check.kind === 'type')?.status, 'partial')
  }
  for (const source of [changed.replace('old', 'new'), changed.replace('unavailable', 'different')])
    assert.equal((await inspect(source, ref)).reason, 'TYPE_CHECK_FAILED')
})

test('targeted types / an original static sibling checks the draft with pinned bytes only', async (t) => {
  const source = "export { render } from './renderer.mts'"
  const sibling = 'src/sub/renderer.mts'
  const { inspect, task, root } = await fixture(t, source, {
    [sibling]: 'export function render(row: { updatedAt: string }) { return row.updatedAt }',
  })
  const before = structuredClone(task.orchestration.project)
  await writeFile(
    path.join(root, sibling),
    'export function render(row: { updatedAt: number }) { return row.updatedAt }'
  )
  const bad = await inspect(draft)
  assert.equal(bad.reason, 'TYPE_CHECK_FAILED')
  const check = bad.targetChecks?.find((item) => item.kind === 'type')
  assert.equal(check?.file, file)
  assert.match(check?.detail ?? '', /^TS2322 \(2,9\)/)
  assert.doesNotMatch(JSON.stringify(bad), /renderer\.mts|row\.updatedAt/)
  const good = await inspect(draft.replace('updatedAt:1', "updatedAt:'today'"))
  assert.equal(good.targetChecks?.find((item) => item.kind === 'type')?.status, 'passed')
  assert.deepEqual(task.orchestration.project, before)
})

test('targeted types / extensionless references use one sibling in TS order and never chase imports', async (t) => {
  const source = [
    "import type { Props } from './Panel'",
    "export { value } from './shared'",
    "export { other } from './shared.ts'",
    "export { foo } from './foo.cts'",
    "export { Bar } from './Bar.tsx'",
    "export { pair } from './pair.js'",
    "import { call } from './missing'",
  ].join('\n')
  const { task, home } = await fixture(t, source, {
    'src/sub/Panel.tsx': "export type { Props } from './nested.ts'",
    'src/sub/nested.ts': 'export type Props = boolean',
    'src/sub/shared.ts': 'export const value = 1, other = 2',
    'src/sub/shared.tsx': 'export const value = 3',
    'src/sub/foo.cts': 'export const foo = 1',
    'src/sub/Bar.tsx': 'export const Bar = 1',
    'src/sub/pair.ts': 'export const pair = 2',
    'src/sub/pair.d.ts': 'export declare const pair: string',
    'src/sub/missing.d.ts': 'export declare function call(): void',
  })
  const state = task.orchestration
  const inputs = await typeDeclarations(state, [file], nativeBuildAccess(home, state))
  assert.deepEqual(
    [...inputs.keys()],
    [
      'src/sub/Panel.tsx',
      'src/sub/shared.ts',
      'src/sub/foo.cts',
      'src/sub/Bar.tsx',
      'src/sub/pair.ts',
      'src/sub/missing.d.ts',
    ]
  )
})

test('targeted types / no authority from a draft, nested or denied name, alias, or sensitive sibling', async (t) => {
  const source = [
    "export * from '../outside.ts'",
    "export * from './child/entry.ts'",
    "export * from './child/../outside.ts'",
    "export * from './blocked'",
    "export * from './other.js'",
    "export * from './aborted'",
    "export * from './alias.ts'",
    "export * from './sensitive.ts'",
    "export * from './large.ts'",
    "export * from './app.config.ts'",
    "export * from './accept.test.ts'",
    "export * from './denied.ts'",
    "void import('./dynamic.ts')",
    "// import './comment.ts'",
  ].join('\n')
  const { task, home, inspect } = await fixture(
    t,
    source,
    {
      'src/outside.ts': contract,
      'src/sub/child/entry.ts': contract,
      'src/sub/outside.ts': contract,
      'src/sub/blocked.ts': contract,
      'src/sub/other.ts': contract,
      'src/sub/other.tsx': contract,
      'src/sub/other.d.ts': contract,
      'src/sub/aborted.ts': 'export const password = "fixture-only"',
      'src/sub/aborted.tsx': contract,
      'src/sub/aborted.d.ts': contract,
      'src/sub/sensitive.ts': 'export const password = "fixture-only"',
      'src/sub/large.ts': contract.padEnd(256 * 1024 + 1),
      'src/sub/app.config.ts': contract,
      'src/sub/accept.test.ts': contract,
      'src/sub/denied.ts': contract,
      'src/sub/dynamic.ts': contract,
      'src/sub/comment.ts': contract,
      'src/sub/introduced.ts': contract,
    },
    async (root) => {
      const outside = path.join(path.dirname(root), 'untrusted.ts')
      await writeFile(outside, contract)
      await link(outside, path.join(root, 'src/sub/alias.ts'))
    }
  )
  const state = task.orchestration
  state.planning.forbiddenPaths = ['src/sub/BLOCKED', 'src/sub/OTHER.ts', 'src/sub/DENIED.ts']
  assert.equal((await typeDeclarations(state, [file], nativeBuildAccess(home, state))).size, 0)
  const candidate = await inspect(
    "import type { RecordView } from './introduced.ts'\nexport const x: RecordView = {updatedAt: 1}"
  )
  assert.equal(candidate.targetChecks?.find((item) => item.kind === 'type')?.status, 'partial')
})

test('targeted types / missing extensions share the declaration probe limit', async (t) => {
  const names = Array.from({ length: 21 }, (_, i) => `export * from './unknown${i}'`)
  const body = [...names, "export * from '../contracts.mjs'", "export * from './beyond.ts'"].join('\n')
  const { task, home } = await fixture(t, body, { 'src/sub/beyond.ts': contract })
  const state = task.orchestration
  const loaded = await typeDeclarations(state, [file], nativeBuildAccess(home, state))
  assert.deepEqual([...loaded.keys()], [declaration])
})

test('targeted types / direct approved declarations only, no new or recursive imports', async (t) => {
  const body = [
    "export type { A } from '../api.cjs'",
    "export * from './direct.js'",
    "import type { B } from './extra.d.ts'",
    "import type { C } from './shadowed.mjs'",
    'const text = "import type { View } from \'../contracts.mjs\'"',
    "// export * from './ignored.mjs'",
    "void import('../dynamic.mjs')",
  ].join('\n')
  const { task, home, inspect } = await fixture(t, body, {
    'src/api.d.cts': "export type A = import('./nested.mjs').Value",
    'src/nested.d.mts': 'export type Value = number',
    'src/sub/direct.d.ts': contract,
    'src/sub/extra.d.ts': 'export type B = string',
    'src/sub/shadowed.d.mts': contract,
    'src/sub/shadowed.mts': 'export type C = boolean',
    'src/sub/ignored.d.mts': contract,
    'src/dynamic.d.mts': contract,
  })
  const state = task.orchestration
  const load = () => typeDeclarations(state, [file], nativeBuildAccess(home, state))
  assert.deepEqual([...(await load()).keys()], ['src/api.d.cts', 'src/sub/direct.d.ts', 'src/sub/extra.d.ts'])
  const candidate = await inspect(
    "import type { RecordView } from '../contracts.mjs'\nexport const x: RecordView = {updatedAt: 1}"
  )
  assert.equal(candidate.targetChecks?.find((item) => item.kind === 'type')?.status, 'partial')
  assert.equal((await typeDeclarations(state, [file])).size, 0)
  const offline = { ...state, planning: { ...state.planning, native: false } }
  assert.equal((await typeDeclarations(offline, [file], nativeBuildAccess(home, offline))).size, 0)
  state.project.source[ref] = header
  await assert.rejects(load(), /基线/)
  state.project.baseline[ref] = sha(header)
  await assert.rejects(load(), { code: 'WORKSPACE_CHANGED' })
})

test('targeted types / paths outside the root, protected files, credentials and links stay out', async (t) => {
  const names = [
    '../../../outside/contracts',
    '/src/contracts',
    'file:///src/contracts',
    'C:/src/contracts',
    'pkg',
    '../hidden/../contracts',
    '..\\\\contracts',
    '../%2e%2e/contracts',
    '../node_modules/a',
    '../denied',
    '../private',
    '../blocked/entry',
    '../filtered',
    '../secrets/x',
    '../.ssh/keys',
    '../linked/contracts',
    '../alias',
    '../sensitive',
    '../oversized',
  ]
  const source = names.map((name) => `export * from '${name}.mjs'`).join('\n')
  const { task, home } = await fixture(
    t,
    source,
    {
      'src/denied.d.mts': contract,
      'src/private.d.mts': contract,
      'src/blocked/entry.d.mts': contract,
      'src/filtered.d.mts': contract,
      'src/sensitive.d.mts': 'export const password = "fixture-only"',
      'src/oversized.d.mts': 'x'.repeat(256 * 1024 + 1),
    },
    async (root) => {
      const outside = path.join(path.dirname(root), 'outside')
      await mkdir(outside)
      await writeFile(path.join(outside, 'contracts.d.mts'), contract)
      await symlink(outside, path.join(root, 'src/linked'), 'junction')
      await link(path.join(outside, 'contracts.d.mts'), path.join(root, 'src/alias.d.mts'))
    }
  )
  const state = task.orchestration
  state.planning.forbiddenPaths = ['src/DENIED.mjs', 'src/private.d.mts', 'src/blocked/']
  assert.equal((await typeDeclarations(state, [file], nativeBuildAccess(home, state))).size, 0)
  await assert.rejects(typeDeclarations(state, [file], nativeBuildAccess(home, state), AbortSignal.abort()), {
    name: 'AbortError',
  })
  state.project.nativeBase = { ...state.project.nativeBase, manifestHash: 'f'.repeat(64) }
  await assert.rejects(typeDeclarations(state, [file], nativeBuildAccess(home, state)), {
    code: 'BASELINE_CORRUPT',
  })
})

test('targeted types / the loader stops at 64 unique probes or 1 MiB of declaration bytes', async (t) => {
  for (const [count, bytes] of [
    [64, 64],
    [4, 256 * 1024],
  ]) {
    const files = Array.from({ length: count + 1 }, (_, i) => `module${i}`)
    const source = files.map((name) => `export * from './${name}.mjs'`).join('\n')
    const extra = Object.fromEntries(files.map((name) => [`src/sub/${name}.d.mts`, contract.padEnd(bytes)]))
    const { task, home } = await fixture(t, source, extra)
    const added = await typeDeclarations(
      task.orchestration,
      [file],
      nativeBuildAccess(home, task.orchestration)
    )
    assert.equal(added.size, count)
    assert(!added.has(`src/sub/module${count}.d.mts`))
  }
})

test('targeted types / a declaration with another unprovided dependency remains partial', async (t) => {
  const { inspect } = await fixture(t, header, {
    [declaration]: `${contract}\nexport type Other = import('./more.mjs').Value\nexport type OtherAmbient = UnprovidedPlatform`,
    'src/more.d.mts': 'export type Value = boolean',
  })
  const fixed = await inspect(draft.replace('updatedAt:1', "updatedAt:'now'"))
  assert.equal(fixed.status, 'succeeded')
  assert.equal(fixed.targetChecks?.find((c) => c.kind === 'type')?.status, 'partial')
  const bad = await inspect(draft)
  assert.equal(bad.reason, 'TYPE_CHECK_FAILED')
  assert.match(bad.targetChecks?.find((c) => c.kind === 'type')?.detail ?? '', /^TS2322/)
})
