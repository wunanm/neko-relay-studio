import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { required } from '../required.mts'
import { projectAdapter, projectTargets, requestedAdapter } from './adapterCatalog.mts'
import { checkEnvironment } from './environment.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { authorizeNative } from './native.mts'
import { planDigest } from './planner.mts'
import { runAcceptance } from './projectAdapters.mts'
import { command, toolEnv } from './projectProcess.mts'
import { goResults, nodeResults, rustResults } from './projectResults.mts'
import { transition } from './workflow.mts'
import { sha256 } from './workspace/manifest.mts'

const go = { id: 'go', root: 'api' },
  rust = { id: 'rust', root: 'cli' },
  node = { id: 'node', root: 'web' },
  python = { id: 'python', root: 'python' }
const files: Record<string, string> = {
  go: 'api/cost.go',
  rust: 'cli/src/lib.rs',
  node: 'web/cost.mjs',
  python: 'python/cost.py',
}
const implementation = (id: string, x: number) =>
  (
    ({
      go: `package cost\nfunc Cost(n int)int{return n*${x}}\n`,
      rust: `pub fn cost(n:i32)->i32 { n*${x} }\n`,
      node: `export const cost=n=>n*${x};\n`,
      python: `def cost(n): return n*${x}\n`,
    }) as Record<string, string>
  )[id]
const pythonExecutable = process.env.NEKO_TEST_PYTHON,
  pythonWheels = process.env.NEKO_TEST_WHEELS
const enabled = process.env.NEKO_TEST_TOOLCHAINS === '1'
const optional = { skip: !enabled, timeout: 240000 }
const planning = (targets: { id: string }[]) => ({
  adapter: targets.length === 1 ? targets[0].id : 'mixed',
  targets,
  native: true,
  engineering: true,
  files: targets.map((t: { id: string }) => files[t.id]),
})
async function scratch(t: import('node:test').TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'neko-checks-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}
async function setup(t: import('node:test').TestContext, targets: { id: string; root: string }[]) {
  const root = await scratch(t)
  async function put(name: string, source: string) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await writeFile(path.join(root, name), source)
  }
  for (const { id } of targets) await put(files[id], implementation(id, 0))
  if (targets.includes(go)) {
    await put('api/go.mod', 'module sample\n\ngo 1.20\n')
    await put(
      'api/cost_test.go',
      'package cost\nimport "testing"\nfunc TestCost(t *testing.T){if Cost(3)!=6{t.Fatal("expected six")}}\nfunc TestSkip(t *testing.T){t.Skip()}\n'
    )
  }
  if (targets.includes(rust)) {
    await put('cli/Cargo.toml', '[package]\nname="neko_sample"\nversion="0.1.0"\nedition="2021"\n')
    await put(
      'cli/tests/cost.rs',
      'use neko_sample::cost;\n#[test]fn price(){assert_eq!(cost(3),6);}\n#[test]#[ignore]fn remote(){}'
    )
  }
  if (targets.includes(node)) {
    await put('web/package.json', '{"type":"module","scripts":{"test":"must-not-run"}}')
    await put(
      'web/cost.test.mjs',
      'import test from "node:test";import assert from "node:assert/strict";import {cost} from "./cost.mjs";test("price",()=>assert.equal(cost(3),6));test.skip("other",()=>{});'
    )
  }
  if (targets.includes(python))
    await put('python/test_cost.py', 'from cost import cost\ndef test_cost(): assert cost(3)==6\n')
  const p = planning(targets)
  const check = (projectTests: object | undefined = projectTargets(p)) =>
    checkEnvironment({
      root,
      project: { projectTests, files: p.files },
      native: true,
      pythonExecutable,
      pythonWheels,
      signal: AbortSignal.timeout(60000),
    })
  async function session() {
    const nativeHome = await scratch(t)
    const env = await check()
    assert.notEqual(env.status, 'blocked', JSON.stringify(env.checks))
    const source = Object.fromEntries(
      await Promise.all(p.files.map(async (f: string) => [f, await readFile(path.join(root, f), 'utf8')]))
    )
    const initialProject = {
        projectTests: env.testPlan,
        adapter: env.adapter,
        engineering: true,
        source,
        files: p.files,
      },
      project: typeof initialProject & { nativeBase?: Awaited<ReturnType<typeof authorizeNative>> } =
        initialProject
    const documents = Object.fromEntries(
      targets.map(({ id }: { id: string }) => [files[id], implementation(id, 2)])
    )
    const state = { project, documents, policy: { budgets: { maxWallMs: 180000 } } }
    project.nativeBase = await authorizeNative(
      nativeHome,
      { workspacePath: root, orchestration: state },
      { baseline: {} },
      {}
    )
    const run = () =>
      runAcceptance({
        root,
        nativeHome,
        state,
        pythonExecutable,
        pythonWheels,
        signal: AbortSignal.timeout(180000),
      })
    return { run, state, nativeHome }
  }
  return { root, put, p, session, check }
}

test('project tests require explicit native consent, matching directories and read-only tests', () => {
  for (const targets of [[go], [rust], [node, python], [go, rust, python, node]]) {
    const p = planning(targets)
    assert.equal(requestedAdapter(p, true), p.adapter)
    assert.equal(projectAdapter({ projectTests: projectTargets(p) }).id, p.adapter)
    for (const patch of [
      { generateTests: true },
      { test: 'a.test.js' },
      { native: false },
      { python: true },
      { visual: true },
      { live: {} },
      { fileOps: [] },
    ])
      assert.throws(() => requestedAdapter({ ...p, ...patch }, true), { code: 'UNSUPPORTED_ADAPTER' })
  }
  const p = planning([go, rust])
  assert.throws(() => requestedAdapter({ files: ['a.js', 'b.go'] }, true), { code: 'UNSUPPORTED_ADAPTER' })
  for (const file of ['api/cost.go', 'api/../x.go', 'api/part//x.go', 'api/COST.go', false])
    assert.throws(() => projectTargets({ ...p, files: [...p.files, file] }), {
      code: 'INVALID_PROJECT_TARGETS',
    })
  for (const targets of [
    [go],
    [rust, rust],
    [go, { ...rust, root: '../cli' }],
    [go, { ...rust, command: 'hello' }],
    [{ id: 'go', root: 'node_modules' }, rust],
    [{ id: '__proto__', root: '.' }, rust],
    [go, { ...rust, root: 'C:/cli' }],
  ])
    assert.throws(() => requestedAdapter({ ...p, targets }, true), { code: 'INVALID_PROJECT_TARGETS' })
  for (const file of [
    'api/cost_test.go',
    'api/vendor/x.go',
    'api/_a.go',
    'api/go.mod',
    'cli/build.rs',
    'cli/src/tests.rs',
    'cli/tests/a.rs',
    'cli/Cargo.toml',
    'other/app.go',
    'web/index.js',
  ])
    assert.throws(() => requestedAdapter({ ...p, files: [...p.files, file] }, true), {
      code: 'INVALID_PROJECT_TARGETS',
    })
  for (const root of ['tests/api', 'vendor/api', 'fixtures', '.data', 'api//internal']) {
    assert.throws(
      () => projectTargets({ adapter: 'go', targets: [{ id: 'go', root }], files: [`${root}/a.go`] }),
      { code: 'INVALID_PROJECT_TARGETS' }
    )
  }
  assert.throws(
    () =>
      projectTargets({
        ...p,
        targets: [go, rust, { id: 'go', root: 'API' }],
        files: [...p.files, 'API/other.go'],
      }),
    { code: 'INVALID_PROJECT_TARGETS' }
  )
  assert.throws(
    () =>
      projectAdapter({
        projectTests: projectTargets(p),
        adapter: { version: 1, id: 'rust', mode: 'cargo-test' },
      }),
    { code: 'INVALID_ADAPTER' }
  )
})

test('read-only sources are reported before provisioning tools and never made writable', async (t) => {
  const { root, check } = await setup(t, [go])
  const source = path.join(root, files.go)
  await chmod(source, 0o444)
  try {
    const report = await check()
    assert.equal(report.status, 'blocked')
    assert.ok(report.checks.some((c) => c.code === 'READ_ONLY_SOURCE'))
    assert.ok((await check()).checks.some((c) => c.code === 'READ_ONLY_SOURCE'))
  } finally {
    await chmod(source, 0o644)
  }
})

test('Go JSON requires named package end events and reconciles every top-level case, including skipped tests', () => {
  const json = (rows: unknown[][]) =>
    rows.map(([Action, Test, Output]) => JSON.stringify({ Action, Test, Package: 'lib', Output })).join('\n')
  const listed = json([['start'], ['output', null, 'TestOne\n'], ['output', null, 'TestTwo\n'], ['pass']])
  const run = [
    ['start'],
    ['run', 'TestOne'],
    ['run', 'TestOne/a'],
    ['pass', 'TestOne/a'],
    ['pass', 'TestOne'],
    ['run', 'TestTwo'],
    ['skip', 'TestTwo'],
    ['pass'],
  ]
  const check = (arr: unknown[][], packages = ['lib']) => goResults(listed, json(arr), packages)
  assert.equal(check(run).passed, 1)
  assert.equal(check(run).discovered, 2)
  assert.equal(check(run).skipped, 1)
  for (const events of [
    run.slice(0, -1),
    run.slice(1),
    run.filter((r) => r[1] !== 'TestTwo'),
    [...run, ['pass', 'TestOne']],
    [['start'], ['pass', 'TestOne'], ['pass']],
    [['start'], ['output', null, 'PASS'], ['pass']],
  ])
    assert.throws(() => check(events))
  assert.throws(() => check(run, ['lib', 'missing']))
})

test('Rust harnesses and node:test require consistent lists, statuses and summaries, never output strings alone', () => {
  const list = 'price: test\nother: test\n2 tests, 0 benchmarks\n'
  const run =
    'running 2 tests\ntest price ... ok\ntest other ... ignored, network\ntest result: ok. 1 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s\n'
  assert.equal(rustResults(list + list, run + run).discovered, 4)
  for (const invalid of [
    'ok',
    run.replace('price', 'other'),
    run.replace('1 passed', '2 passed'),
    run + run,
    run.replace('0 filtered', '1 filtered'),
  ])
    assert.throws(() => rustResults(list, invalid))
  const counts = { tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0 }
  const events = [
    { name: 'one', status: 'passed' },
    { counts, success: true },
  ]
  assert.equal(nodeResults([{ file: 'a', events }]).tests, 1)
  assert.throws(() => nodeResults([{ file: 'a', events: events.slice(1) }]))
  assert.throws(() => nodeResults([{ file: 'a', events: [...events, { counts, success: true }] }]))
})

test('host commands bound output, strip inherited secrets and stop on cancellation', async (t) => {
  const cwd = await scratch(t)

  const env: NodeJS.ProcessEnv = { ...toolEnv(cwd), ELECTRON_RUN_AS_NODE: '1' }
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.HTTP_PROXY, undefined)
  await assert.rejects(
    command(process.execPath, ['-e', 'console.log("z".repeat(2000))'], { cwd, env, limit: 100 }),
    { code: 'TEST_OUTPUT_LIMIT' }
  )
  const ac = new AbortController()
  const run = command(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd, env, signal: ac.signal })
  setTimeout(() => ac.abort(), 180)
  await assert.rejects(run, { name: 'AbortError' })
})

test('untrusted project tools, unsupported modes and missing test inputs cannot reach a planner', async (t) => {
  const { root, put, p } = await setup(t, [go])
  const { input, request } = await fixture(t)
  const previous = process.env.NEKO_GO_EXECUTABLE
  const name = `api/go${process.platform === 'win32' ? '.exe' : ''}`
  await put(name, 'not an executable')
  process.env.NEKO_GO_EXECUTABLE = path.join(root, name)
  try {
    const report = await request('orchestration/project/environment', {
      workspacePath: root,
      planning: { ...p, goExecutable: process.execPath },
    })
    assert.equal(report.status, 'blocked')
    assert.ok(report.checks.some((c: { code: string }) => c.code === 'GO_UNAVAILABLE'))
    assert.ok(!JSON.stringify(report).includes(root))
    const bad = await request(
      tasks,
      {
        ...input,
        mode: 'smart',
        team: {},
        workspacePath: root,
        planning: { ...p, files: ['api/cost_test.go'] },
      },
      400
    )
    assert.equal(bad.code, 'INVALID_PROJECT_TARGETS')
  } finally {
    if (previous === undefined) delete process.env.NEKO_GO_EXECUTABLE
    else process.env.NEKO_GO_EXECUTABLE = previous
  }
})

test(
  'Go module approval pins tests, manifest, toolchain, active source and test set',
  optional,
  async (t) => {
    const { root, put, check, session } = await setup(t, [go])
    const report = await check()
    assert.equal(report.status, 'ready', JSON.stringify(report))
    await rm(path.join(root, 'api/go.mod'))
    assert.ok((await check()).checks.some((c) => c.code === 'GO_MANIFEST'))
    await put('api/go.mod', 'module sample\n\ngo 1.20\nreplace dep => ../outside')
    assert.ok((await check()).checks.some((c) => c.code === 'GO_MANIFEST'))
    await put('api/go.mod', 'module sample\n\ngo 1.20\nrequire example.org/a v1.0.0')
    assert.ok((await check()).checks.some((c) => c.code === 'GO_DEPS'))
    await put('api/go.mod', 'module sample\n\ngo 1.20\n\n')
    assert.ok((await check(report.testPlan)).checks.some((c) => c.code === 'WORKSPACE_CHANGED'))
    const { run, state, nativeHome } = await session()
    state.documents[files.go] = 'package cost\nfunc Bad('
    const syntax = await run()
    assert.equal(syntax.build?.status, 'failed')
    assert.deepEqual(syntax.build.failure?.paths, [files.go])
    state.documents[files.go] = implementation('go', 1)
    const wrong = await run()
    assert.equal(wrong.result?.status, 'failed', JSON.stringify(wrong))
    assert.equal(wrong.result.failures, 1)
    assert.deepEqual(wrong.result.failure?.paths, [files.go])
    state.documents[files.go] = implementation('go', 2)
    const ok = await run()
    assert.equal(ok.result?.status, 'passed', JSON.stringify(ok))
    assert.equal(ok.result.passed, 1)
    assert.equal(ok.result.skipped, 1)
    assert.equal(await readFile(path.join(root, files.go), 'utf8'), implementation('go', 0))
    assert.deepEqual(await readdir(path.join(nativeHome, 'ws')), [])
  }
)

test(
  'offline Go and Cargo dependencies must match the manifests, then build and test from vendor only',
  optional,
  async (t) => {
    const { put, session, check } = await setup(t, [go, rust])
    await put('api/go.mod', 'module sample\n\ngo 1.20\nrequire example.org/pricing v1.0.0\n')
    const modules = '# example.org/pricing v1.0.0\n## explicit; go 1.20\nexample.org/pricing\n'
    await put('api/vendor/modules.txt', modules.replace('1.0.0', '1.1.0'))
    await put('api/vendor/example.org/pricing/price.go', 'package pricing\nconst Rate=2\n')
    await put(
      'cli/Cargo.toml',
      '[package]\nname="neko_sample"\nversion="0.1.0"\nedition="2021"\n[dependencies]\npricing="1.0.0"\n'
    )
    const meta = '[package]\nname="pricing"\nversion="1.0.0"\nedition="2021"\n'
    const lib = 'pub const RATE: i32 = 2;\n'
    const checksum = sha256('offline fixture package')
    const digests = { 'Cargo.toml': sha256(meta), 'src/lib.rs': sha256(lib) }
    await put('cli/vendor/pricing/Cargo.toml', meta)
    await put('cli/vendor/pricing/src/lib.rs', lib)
    await put(
      'cli/Cargo.lock',
      'version = 3\n\n[[package]]\nname = "neko_sample"\nversion = "0.1.0"\ndependencies = ["pricing"]\n' +
        '\n[[package]]\nname = "pricing"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "' +
        checksum +
        '"\n'
    )
    const vendor = 'cli/vendor/pricing/.cargo-checksum.json'
    await put(vendor, JSON.stringify({ files: digests, package: sha256('different package') }))
    const bad = await check()
    for (const code of ['GO_DEPS', 'RUST_DEPS'])
      assert.ok(
        bad.checks.some((c) => c.code === code),
        JSON.stringify(bad)
      )
    await put('api/vendor/modules.txt', modules)
    await put(vendor, JSON.stringify({ files: digests, package: checksum }))
    const { run, state } = await session()
    assert.ok(
      required(state.project.projectTests, 'state.project.projectTests').targets.every((t) => t.vendor)
    )
    state.documents[files.go] =
      'package cost\nimport "example.org/pricing"\nfunc Cost(n int)int{return n*pricing.Rate}\n'
    state.documents[files.rust] = 'pub fn cost(n:i32)->i32 { n*pricing::RATE }\n'
    const r = await run()
    assert.equal(r.result?.status, 'passed', JSON.stringify(r))
    assert.equal(r.result.passed, 2)
    assert.equal(r.result.skipped, 2)
  }
)

test(
  'Cargo approval never executes build scripts or project config, rejects unsupported dependencies and empty/ignored suites',
  optional,
  async (t) => {
    const { root, put, check, session } = await setup(t, [rust])
    await put('cli/build.rs', 'compile_error!("must not run during inspection");')
    await put('cli/.cargo/config.toml', '[build]\nrustc="untrusted"\n')
    const report = await check()
    assert.equal(report.status, 'warning', JSON.stringify(report))
    assert.ok(report.checks.some((c) => c.code === 'RUST_BUILD_SCRIPT'))
    await put(
      'cli/Cargo.toml',
      '[package]\nname="neko_sample"\nversion="0.1.0"\n[dependencies]\nfoo={path="../external"}\n'
    )
    assert.ok((await check()).checks.some((c) => c.code === 'RUST_DEPS'))
    await put('cli/Cargo.toml', '[package]\nname="neko_sample"\nversion="0.1.0"\nedition="2021"')
    await put('cli/build.rs', 'fn main(){}')
    for (const suite of ['', '#[test]#[ignore]fn ignore(){}']) {
      await put('cli/tests/cost.rs', suite)
      const { run } = await session()
      const r = await run()
      assert.equal(r.build?.status, 'passed', JSON.stringify(r))
      assert.equal(r.result?.status, 'failed', JSON.stringify(r))
      assert.equal(r.result?.failure, undefined)
    }
    await put('cli/tests/cost.rs', '#[test]fn a(){assert!(true)}')
    const { run, state } = await session()
    state.documents[files.rust] += '#[test]fn extra(){}'
    const changed = await run()
    assert.equal(changed.build?.status, 'not_run')
    assert.match(required(changed.build.detail, 'detail'), /内联测试/)
    assert.ok(!(await readdir(path.join(root, 'cli'))).includes('Cargo.lock'))
  }
)

test('four real toolchains accept a single revision with separate scopes and reject incomplete test results', {
  ...optional,
  skip: !enabled || !pythonExecutable || !pythonWheels,
}, async (t) => {
  const { session, put, check } = await setup(t, [node, python, rust, go])
  const { run, state } = await session()
  const plan = state.project.projectTests
  for (const name of ['web/cost.test.mjs', 'python/test_cost.py', 'cli/tests/cost.rs', 'api/cost_test.go'])
    assert.match(required(required(plan, 'plan').hashes[name], name), /^[a-f0-9]{64}$/)
  const r = await run()
  assert.equal(r.result?.status, 'passed', JSON.stringify(r))
  assert.equal(r.result.passed, 4)
  assert.equal(r.result.skipped, 3)
  assert.equal(r.result.targets?.length, 4)
  assert.ok(r.result.targets.every((t) => t.status === 'passed' && t.passed === 1))
  assert.equal(r.build?.adapter?.mode, 'joint')
  assert.equal(r.result.adapter?.id, 'mixed')
  await put('python/pytest.ini', '[pytest]\naddopts = -k nothing\n')
  assert.ok((await check(plan)).checks.some((c) => c.code === 'WORKSPACE_CHANGED'))
})

test(
  'native Rust repairs in the original thread, checks approval and restart, retests without model calls and verifies final writeback',
  optional,
  async (t) => {
    const { root, put, p } = await setup(t, [rust])
    const file = files.rust
    let plans = 0,
      calls = 0
    const agent = {
      agentId: 'author',
      modelId: 'sim',
      health: { status: 'available' },
      capabilities: { tags: ['text'] },
      async run({ kind, prompt }: { kind: string; prompt: string }) {
        assert.equal(kind, 'planner')
        assert.match(prompt, /业务源码/)
        plans++
        return {
          status: 'succeeded',
          summary: JSON.stringify({
            strategy: 'team',
            deliverable: 'project',
            taskType: 'integration',
            difficulty: 'medium',
            why: 'price',
            acceptance: ['3 items cost 6'],
            steps: [{ slot: 1, duty: 'developer', files: [file], goal: 'price', after: [] }],
          }),
        }
      },
      async runNative({
        native,
        prompt,
      }: {
        native: {
          threadId: string
          hostProjectChecks: unknown
          onThread: (arg1: string) => void
          workspacePath: string
        }
        prompt: string
      }) {
        if (calls) {
          assert.equal(native.threadId, 'rust-thread')
          assert.match(prompt, /price/)
        }
        assert.equal(native.hostProjectChecks, true)
        native.onThread('rust-thread')
        await writeFile(
          path.join(native.workspacePath, file),
          required(implementation('rust', ++calls), 'implementation')
        )
        return { status: 'succeeded', summary: 'implemented' }
      },
    }
    const { request, desktopProject, input, restart } = await fixture(t, null, { localAgents: [agent] })
    const body = {
      ...input,
      mode: 'smart',
      workspacePath: root,
      planning: p,
      selection: { candidates: ['author'] },
      team: { mode: 'fixed', roles: { author: 'developer' }, size: 1, parallelism: 1, alternates: [] },
      automation: { maxReworks: 2, autoDeliver: true },
      budgets: { maxCalls: 8, maxWallMs: 240000 },
    }
    const { task } = await request(tasks, body, 201)
    const id = task.id,
      route = `${tasks}/${id}`
    const proposal = await waitFor(request, route, 'awaiting_approval', 18000)
    const { planHash, planVersion, project } = proposal.orchestration
    const copy = structuredClone(proposal.orchestration)
    copy.project.projectTests.targets[0].version = 'other'
    assert.notEqual(planDigest(copy, JSON.stringify), planDigest(proposal.orchestration, JSON.stringify))
    assert.equal(project.adapter.mode, 'cargo-test')
    assert.equal(calls, 0)
    await restart()
    const current = (await request(route)).task
    const approve = {
      expectedUpdatedAt: current.updatedAt,
      idempotencyKey: 'grant',
      decision: 'approve',
      gate: 'plan',
      planHash,
      planVersion,
    }
    await request(`${route}/approval`, approve, 403)
    const testFile = 'cli/tests/cost.rs',
      original = await readFile(path.join(root, testFile), 'utf8')
    await put(testFile, `${original}\n`)
    await assert.rejects(desktopProject({ action: 'approval', id, body: approve }), {
      code: 'WORKSPACE_CHANGED',
    })
    assert.equal(calls, 0)
    await put(testFile, original)
    await desktopProject({ action: 'approval', id, body: approve })
    const ready = await waitFor(request, route, 'awaiting_merge_approval', 90000)
    const s = ready.orchestration
    assert.equal(calls, 2)
    assert.equal(s.testResult.passed, 1)
    assert.equal(s.testResult.skipped, 1)
    assert.equal(s.policy.automation.autoDeliver, false)
    assert.equal(s.repairs.length, 1)
    assert.equal(s.evidence.find((e: { failures: number }) => e.failures === 1).validity, 'superseded')
    const agreement = { type: 'approval', decision: 'approve', gate: 'merge', subjectHash: s.subjectHash }
    const ctx = {
      actor: 'desktop',
      subjectHash: s.subjectHash,
      acceptanceDefHash: s.evidence.at(-1).acceptanceDefHash,
    }
    assert.equal(required(transition(s, agreement, ctx), 'transition').status, 'completed')
    for (const [gate, patch] of [
      ['build', { outputs: [{ name: file }] }],
      ['build', { outputs: [null] }],
      ['build', { outputs: 'bad' }],
      ['build', { targets: [] }],
      ['node_test', { observed: [] }],
      ['node_test', { observed: s.testResult.observed.slice().reverse() }],
      ['node_test', { testHash: 'other' }],
      ['node_test', { baselineHash: 'other' }],
      ['node_test', { collectionHash: 'other' }],
      ['node_test', { targets: [] }],
      ['node_test', { targets: [{ ...s.testResult.targets[0], skipped: 2 }] }],
      ['node_test', { adapter: { id: 'node' } }],
    ] as const) {
      const evidence = s.evidence.map((e: { gateId: string }) => (e.gateId === gate ? { ...e, ...patch } : e))
      assert.throws(() => transition({ ...s, evidence }, agreement, ctx), { code: 'GATE_PENDING' })
    }
    const again = { expectedUpdatedAt: ready.updatedAt, idempotencyKey: 'again', subjectHash: s.subjectHash }
    await request(`${route}/test`, again, 403)
    await desktopProject({ action: 'test', id, body: again })
    const retested = await waitFor(request, route, 'awaiting_merge_approval', 60000)
    assert.equal(plans, 1)
    assert.equal(calls, 2)
    assert.equal(
      retested.orchestration.evidence.filter((e: { gateId: string }) => e.gateId === 'node_test').length,
      3
    )
    assert.equal(await readFile(path.join(root, file), 'utf8'), implementation('rust', 0))
    const merge = { ...agreement, expectedUpdatedAt: retested.updatedAt, idempotencyKey: 'write' }
    // An external edit to the actual write target needs fresh approval.
    await put(file, implementation('rust', 1))
    await assert.rejects(desktopProject({ action: 'approval', id, body: merge }), {
      code: 'WRITEBACK_REVIEW_REQUIRED',
    })
    assert.equal(await readFile(path.join(root, file), 'utf8'), implementation('rust', 1))
    await put(file, implementation('rust', 0))
    // Only the implementation is being delivered. Preserve the developer's test edit.
    await put(testFile, `${original}//external`)
    await desktopProject({ action: 'approval', id, body: merge })
    await restart()
    assert.equal(await readFile(path.join(root, testFile), 'utf8'), `${original}//external`)
    assert.equal((await request(route)).task.orchestration.status, 'completed')
    assert.equal(await readFile(path.join(root, file), 'utf8'), implementation('rust', 2))
    assert.equal((await request(`${route}/ledger`)).ledger.length, 3)
  }
)

test('Cargo workspace / fixed members, internal edges, invalid roots and source classification', async () => {
  const { cargoMembers } = await import('./projectToolchains.mts')
  const manifest = { workspace: { members: ['lib', 'crates/runner'] } }
  const packages: Record<string, string> = {
    'lib/Cargo.toml': '[package]\nname="cost"\nversion="0.1.0"',
    'crates/runner/Cargo.toml':
      '[package]\nname="runner"\nversion="0.1.0"\n[dependencies]\ncost={path="../../lib"}',
  }
  const inspect = (m: Parameters<typeof cargoMembers>[1]) =>
    cargoMembers(process.cwd(), m, '1.85.0', async (f) => packages[f])
  assert.equal((await inspect(manifest)).length, 2)
  const scope = projectTargets({ files: ['lib/src/lib.rs', 'crates/runner/src/main.rs'], adapter: 'rust' })
  assert.equal(scope.targets[0].files.length, 2)
  await assert.rejects(inspect({ workspace: { members: ['../outside'] } }), { code: 'RUST_MANIFEST' })
  packages['crates/runner/Cargo.toml'] = packages['crates/runner/Cargo.toml'].replace(
    '../../lib',
    '../../../outside'
  )
  await assert.rejects(inspect(manifest), { code: 'RUST_MANIFEST' })
})
test(
  'Cargo workspace / isolated build includes two explicit crates, tests bind to both',
  optional,
  async (t) => {
    const { put, p, check, root } = await setup(t, [rust])
    await rm(path.join(root, 'cli/src'), { recursive: true })
    await rm(path.join(root, 'cli/tests'), { recursive: true })
    await put('cli/Cargo.toml', '[workspace]\nmembers=["lib","app"]\nresolver="2"\n')
    await put('cli/lib/Cargo.toml', '[package]\nname="cost"\nversion="0.1.0"\nedition="2021"\n')
    await put('cli/lib/src/lib.rs', 'pub fn value()->i32{0}')
    await put(
      'cli/app/Cargo.toml',
      '[package]\nname="app"\nversion="0.1.0"\nedition="2021"\n[dependencies]\ncost={path="../lib"}\n'
    )
    await put('cli/app/src/lib.rs', 'pub fn calculate()->i32{cost::value()}')
    await put('cli/app/tests/test.rs', '#[test]fn sample(){assert_eq!(app::calculate(),2)}')
    const file = 'cli/lib/src/lib.rs'
    p.files = [file]
    const env = await check()
    assert.notEqual(env.status, 'blocked', JSON.stringify(env.checks))
    const nativeHome = await scratch(t)
    const initialProject = {
        projectTests: env.testPlan,
        adapter: env.adapter,
        engineering: true,
        files: p.files,
        source: { [file]: 'pub fn value()->i32{0}' },
      },
      project: typeof initialProject & { nativeBase?: Awaited<ReturnType<typeof authorizeNative>> } =
        initialProject
    const state = {
      project,
      documents: { [file]: 'pub fn value()->i32{2}' },
      policy: { budgets: { maxWallMs: 180000 } },
    }
    project.nativeBase = await authorizeNative(
      nativeHome,
      { workspacePath: root, orchestration: state },
      { baseline: {} },
      {}
    )
    const result = await runAcceptance({ root, nativeHome, state, signal: AbortSignal.timeout(180000) })
    assert.equal(result.result?.passed, 1, JSON.stringify(result))
  }
)

test(
  'Go one module / several packages, an internal test imports the repaired library and a failed test cannot pass',
  optional,
  async (t) => {
    const { put, session } = await setup(t, [go])
    await put(
      'api/pricing/total.go',
      'package pricing\nimport "sample"\nfunc Total(n int)int{return cost.Cost(n)+1}\n'
    )
    await put(
      'api/pricing/total_test.go',
      'package pricing\nimport "testing"\nfunc TestTotal(t *testing.T){if Total(3)!=7{t.Fatal("wrong total")}}\n'
    )
    const { run, state } = await session()
    const result = await run()
    assert.equal(result.result?.status, 'passed', JSON.stringify(result))
    assert.equal(result.result.passed, 2)
    assert.equal(result.result.skipped, 1)
    state.documents[files.go] = implementation('go', 1)
    const failed = await run()
    assert.equal(failed.result?.status, 'failed', JSON.stringify(failed))
    assert.ok(required(failed.result.failures, 'failures') >= 2)
  }
)
