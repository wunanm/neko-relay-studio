import { stateFixture } from './sparseFixture.mjs'
import { required } from '../required.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, link, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fixture, tasks, waitFor } from './fixture.mjs'
import { detectProject, projectAdapter, requestedAdapter } from './adapterCatalog.mjs'
import { inspectProject } from './projectInspection.mjs'
import { runSession } from './adapterLifecycle.mjs'
import { runAcceptance } from './projectAdapters.mjs'
import { generateSuite, generatedTestFile } from './generatedTests.mjs'
import { transition } from './workflow.mjs'
import { planDigest } from './planner.mjs'
import { resolveScripts, projectTree } from './projectScripts.mjs'

const pythonExecutable = process.env.NEKO_TEST_PYTHON
async function scratch(t: import('node:test').TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-adapter-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}
const timeout = () => AbortSignal.timeout(30000)
const inc = { criterion: 1, title: 'increment', kind: 'call', input: '["inc",2]', expected: '3' }
function snapshot(file: string, text: string) {
  const initialProject = {
      files: [file],
      engineering: true,
      python: file.endsWith('.py'),
      test: generatedTestFile,
      references: [],
      source: {},
      baseline: { [file]: null },
    },
    project: typeof initialProject & {
      suite?: ReturnType<typeof generateSuite>
      adapter?: { id: string; version: number; mode: string }
    } = initialProject
  project.suite = generateSuite([{ file, ...inc }], project, [1])
  const initial = { project, policy: { automation: {} }, documents: { [file]: text } }
  const resultWithOptions: typeof initial & { planning?: { engineering: boolean } } = initial
  return resultWithOptions
}

test('project detection is deterministic, preserves competing manifests and never promotes helper scripts', () => {
  for (const [file, type] of Object.entries({
    'src/main.tsx': 'node',
    'lib.cjs': 'node',
    'src/foo.py': 'python',
    'requirements-dev.txt': 'python',
    'go.work': 'go',
    'src/feature.rs': 'rust',
    'readme.md': 'unknown',
  }))
    assert.equal(detectProject([file]).type, type)
  assert.equal(detectProject(['tasks.py', 'web/package.json']).type, 'node')
  assert.equal(detectProject(['foo.ts', 'api.py']).type, 'mixed')
  const files = [
    'b/Cargo.toml',
    'a/Cargo.toml',
    'a/Cargo.toml',
    'api/go.mod',
    'web/tsconfig.json',
    'tools.py',
  ]
  const result = detectProject(files)
  assert.deepEqual(result, detectProject(files.reverse()))
  assert.equal(result.type, 'mixed')
  assert.deepEqual(
    result.candidates.find((c) => c.id === 'rust'),
    {
      id: 'rust',
      kind: 'manifest',
      count: 2,
      evidence: ['a/Cargo.toml', 'b/Cargo.toml'],
      modes: [{ mode: 'cargo-test' }],
    }
  )
  assert.equal(
    required(
      result.candidates.find((c) => c.id === 'python'),
      'find'
    ).modes[0].blocked,
    'PYTHON_UNAVAILABLE'
  )
})

test('local inspection returns only safe names, skips links, credentials and generated trees, and reports truncation', async (t) => {
  const parent = await scratch(t),
    root = path.join(parent, 'repo')
  const put = async (file: string) => {
    const dest = path.join(root, file)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, 'private content')
  }
  for (const dir of [
    'vendor',
    'node_modules',
    'dist',
    'build',
    'venv',
    '.venv',
    '__pycache__',
    '.git',
    '.neko',
    'credentials',
    'secret-data',
  ])
    await put(`${dir}/Cargo.toml`)
  await put('private/go.mod')
  await put('README.md')
  await link(path.join(root, 'README.md'), path.join(root, 'setup.py'))
  await mkdir(path.join(parent, 'elsewhere'))
  await writeFile(path.join(parent, 'elsewhere', 'package.json'), '{}')
  await symlink(
    path.join(parent, 'elsewhere'),
    path.join(root, 'external'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  const options = { protectedPaths: [path.join(root, 'private', 'go.mod')] }
  assert.equal((await inspectProject(root, options)).type, 'unknown')
  await assert.rejects(inspectProject(path.join(root, 'external')), { code: 'INVALID_WORKSPACE' })
  await put('api/pyproject.toml')
  await put('a/b/c/d/e/f/g/h/i/Cargo.toml')
  const result = await inspectProject(root, options)
  assert.equal(result.partial, true)
  assert.equal(result.type, 'python')
  assert.deepEqual(result.candidates[0].evidence, ['api/pyproject.toml'])
  assert.ok(!JSON.stringify(result).includes('private content'))
})

test('HTTP and desktop use the same read-only inspection and ignore caller-supplied host settings', async (t) => {
  const { request, desktopProject } = await fixture(t)
  const root = await scratch(t)
  await writeFile(path.join(root, 'package.json'), '{"scripts":{"postinstall":"should-never-run"}}')
  await writeFile(path.join(root, 'setup.py'), 'raise Exception("side effect")')
  const post = 'orchestration/project/inspect'
  const report = await request(post, {
    workspacePath: root,
    pythonExecutable: process.execPath,
    browser: true,
  })
  assert.deepEqual(report, await desktopProject({ action: 'inspect', root }))
  assert.equal(report.type, 'mixed')
  assert.equal(report.partial, false)
  assert.equal(report.candidates[0].modes[1].blocked, 'BROWSER_UNAVAILABLE')
  assert.equal(report.candidates[1].modes[0].blocked, 'PYTHON_UNAVAILABLE')
  assert.ok(!JSON.stringify(report).includes('should-never-run'))
  assert.deepEqual((await readdir(root)).sort(), ['package.json', 'setup.py'])
  await request(post, { workspacePath: path.parse(root).root }, 400)
  await request(post, { workspacePath: '../unsafe' }, 400)
})

test('incompatible or implicit Python, unsupported adapters and arbitrary executable requests fail before scheduling', async (t) => {
  const { request, input } = await fixture(t)
  const planning = { engineering: true, native: true, generateTests: true, files: ['maths.py'] }
  for (const [options, code] of [
    [{}, 'PYTHON_OPT_IN_REQUIRED'],
    [{ adapter: 'python' }, 'PYTHON_UNAVAILABLE'],
    [{ python: true }, 'PYTHON_UNAVAILABLE'],
    [{ adapter: 'node', python: true }, 'INVALID_ADAPTER'],
    [{ adapter: 'go' }, 'UNSUPPORTED_ADAPTER'],
    [{ files: ['main.rs'] }, 'UNSUPPORTED_ADAPTER'],
    [{ adapter: { id: 'node', command: 'custom' } }, 'UNSUPPORTED_ADAPTER'],
  ] as const) {
    const res = await request(
      tasks,
      {
        ...input,
        mode: 'smart',
        team: {},
        planning: { ...planning, ...options, pythonExecutable: process.execPath },
      },
      400
    )
    assert.equal(res.code, code)
  }
  assert.equal(requestedAdapter({ ...planning, python: true }, true), 'python')
  assert.throws(() => generateSuite([], { ...planning, python: true }, ['math']), {
    code: 'INVALID_TEST_CASE',
  })
  for (const option of [
    { native: false },
    { files: ['a.py', 'b.ts'] },
    { live: true },
    { visual: true },
    { generateTests: false },
  ])
    assert.throws(() => requestedAdapter({ ...planning, adapter: 'python', ...option }, true), {
      code: 'PYTHON_UNAVAILABLE',
    })
})

test('the plan binds the adapter version. Legacy tasks keep their digest and stale descriptors cannot dispatch', async () => {
  const state = snapshot('inc.ts', 'export function inc(n:number){return n+1}')
  state.planning = { engineering: true }
  const original = planDigest(stateFixture(state), JSON.stringify)
  assert.ok(!original.includes('adapter'))
  state.project.adapter = projectAdapter(state.project)
  const pinned = planDigest(stateFixture(state), JSON.stringify)
  assert.notEqual(pinned, original)
  state.project.adapter.version++
  assert.notEqual(planDigest(stateFixture(state), JSON.stringify), pinned)
  await assert.rejects(runAcceptance({ state, signal: timeout() }), { code: 'INVALID_ADAPTER' })
  delete state.project.adapter
  assert.equal(planDigest(stateFixture(state), JSON.stringify), original)
  const { build, result } = await runAcceptance({ state, signal: timeout() })
  assert(build && result)
  assert.equal(build.status, 'passed')
  assert.deepEqual(build.adapter, { id: 'node', mode: 'snapshot', version: 1 })
  assert.deepEqual(result.adapter, build.adapter)
  assert.equal(result.status, 'passed', result.detail)
  state.documents['inc.ts'] = 'export const inc=;'
  const bad = await runAcceptance({ state, signal: timeout() })
  assert.equal(bad.build?.status, 'failed')
  assert.equal(bad.result, undefined)
})

test('lifecycle always cleans up on cancellation, missing receipts, setup errors and failed checks', async () => {
  for (const mode of ['cancel', 'empty', 'setup', 'failed', 'passed']) {
    const calls: string[] = [],
      controller = new AbortController()
    const result = runSession(
      {
        prepare() {
          calls.push('prepare')
          if (mode === 'setup') throw Error('setup')
        },
        build() {
          calls.push('build')
          if (mode === 'cancel') controller.abort()
          return mode === 'empty' ? {} : { status: 'passed' }
        },
        test() {
          calls.push('test')
          return { result: { status: mode === 'failed' ? 'failed' : 'passed' } }
        },
        start() {
          calls.push('start')
        },
        accept() {
          calls.push('accept')
          return { result: { status: 'passed' } }
        },
        cleanup() {
          calls.push('cleanup')
        },
      },
      controller.signal
    )
    if (mode === 'setup') await assert.rejects(result, /setup/)
    if (mode === 'empty') await assert.rejects(result, { code: 'INCOMPLETE_ACCEPTANCE' })
    if (mode === 'cancel') await assert.rejects(result, { name: 'AbortError' })
    if (['passed', 'failed'].includes(mode)) assert.equal((await result).result?.status, mode)
    const n = { setup: 1, cancel: 2, empty: 2, failed: 3, passed: 5 }[mode]
    assert.deepEqual(calls, [...['prepare', 'build', 'test', 'start', 'accept'].slice(0, n), 'cleanup'])
  }
})

test('Python syntax failure stops the runner and a missing interpreter never becomes a code failure', {
  skip: !pythonExecutable,
}, async (t) => {
  const state = snapshot('inc.py', 'def inc(')
  await assert.rejects(
    runAcceptance({
      state,
      signal: timeout(),
      pythonExecutable: path.join(await scratch(t), 'missing.exe'),
    }),
    { code: 'PYTHON_UNAVAILABLE' }
  )
  const check = () => runAcceptance({ state, signal: timeout(), pythonExecutable })
  const bad = await check()
  assert.equal(bad.build?.status, 'failed')
  assert.deepEqual(bad.build?.failure?.paths, ['inc.py'])
  assert.equal(bad.result, undefined)
  state.documents['inc.py'] = 'def inc(n): return n'
  const wrong = await check()
  assert.equal(wrong.build?.status, 'passed')
  assert.equal(wrong.result?.status, 'failed')
  assert.deepEqual(wrong.result.failure?.paths, ['inc.py'])
  assert.equal(wrong.result.adapter?.mode, 'functions')
  // An already-imported standard library module must not satisfy the candidate's cases.
  const collision = snapshot('json.py', 'def loads(s): return 0')
  collision.project.suite = generateSuite(
    [{ ...inc, file: 'json.py', input: '["loads","3"]' }],
    collision.project,
    [1]
  )
  const shadow = await runAcceptance({ state: collision, signal: timeout(), pythonExecutable })
  assert.equal(shadow.result?.status, 'failed')
  assert.match(required(shadow.result.detail, 'detail'), /module name conflicts/)
})

test('approved npm lifecycle preserves script evidence, browser results and original files', async (t) => {
  const parent = await scratch(t),
    root = path.join(parent, 'web')
  await mkdir(root)
  const write = (name: string, value: string) => writeFile(path.join(root, name), value)
  await write(
    'package.json',
    JSON.stringify({ scripts: { build: 'node build.mjs', test: 'node check.mjs', serve: 'node serve.mjs' } })
  )
  await write(
    'build.mjs',
    "import {writeFileSync} from 'node:fs';import {n} from './app.mjs';writeFileSync('built.txt',String(n));"
  )
  await write(
    'check.mjs',
    "import {readFileSync} from 'node:fs';if(readFileSync('built.txt','utf8')!=='2')process.exit(1);"
  )
  await write(
    'serve.mjs',
    "import {createServer} from 'node:http';import {n} from './app.mjs';createServer((_,res)=>res.end(String(n))).listen(+process.env.PORT,process.env.HOST);"
  )
  await write('app.mjs', 'export const n=1;')
  const live = await resolveScripts(
    root,
    { build: ['package.json#build'], test: ['package.json#test'], web: 'package.json#serve', route: '/' },
    {}
  )
  const tree = await projectTree(root, live, {})
  const project = {
    engineering: true,
    live,
    tree,
    files: ['app.mjs'],
    source: {},
    suite: { cases: [{ id: 'page', kind: 'browser', file: 'app.mjs' }] },
  }
  const state = {
    startedAt: new Date().toISOString(),
    policy: { budgets: { maxWallMs: 40000 } },
    project,
    documents: { 'app.mjs': 'export const n=2;' },
  }
  const urls: string[] = []
  const browser = async ({
    endpoints,
  }:
    | { endpoints?: { web: string } }
    | (import('./browserCases.mjs').BrowserRequest & { endpoints?: { web: string } })) => {
    assert(endpoints)
    urls.push(endpoints.web)
    assert.equal(await (await fetch(endpoints.web)).text(), '2')
    return { jpeg: Buffer.from('fixture'), issues: [] }
  }
  const check = () => runAcceptance({ root, options: {}, state, signal: timeout(), browser })
  const { projectRun, result, images, build } = await check()
  assert(projectRun && result && images)
  assert.equal(projectRun.status, 'passed', projectRun.detail)
  assert.equal(build, undefined)
  assert.deepEqual(
    projectRun.steps?.map((s: { phase: unknown }) => s.phase),
    ['snapshot', 'build', 'test', 'web', 'browser']
  )
  assert.equal(projectRun.adapter?.mode, 'live')
  assert.equal(result.status, 'passed', result.detail)
  assert.equal(result.screenshots?.length, 2)
  assert.ok(images.size)
  assert.equal(urls.length, 2)
  await assert.rejects(fetch(urls[0]))
  assert.deepEqual(await readdir(parent), ['web'])
  assert.equal(await readFile(path.join(root, 'app.mjs'), 'utf8'), 'export const n=1;')
  await write('app.mjs', 'export const n=3;')
  const changed = await check()
  assert.equal(changed.projectRun?.status, 'failed')
  assert.deepEqual(
    changed.projectRun.steps?.map((s: { phase: unknown }) => s.phase),
    ['snapshot']
  )
  assert.equal(changed.result, undefined)
  assert.deepEqual(await readdir(parent), ['web'])
})

test('native Python runs through desktop approval, automatic repair, restart and matching evidence', {
  skip: !pythonExecutable,
}, async (t) => {
  const root = await scratch(t),
    file = 'inc.py'
  await writeFile(path.join(root, file), 'def inc(n): return 0')
  let calls = 0
  const agent = {
    agentId: 'author',
    modelId: 'sim',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run({ kind }: { kind: string }) {
      assert.equal(kind, 'planner')
      return {
        status: 'succeeded',
        summary: JSON.stringify({
          strategy: 'team',
          deliverable: 'project',
          taskType: 'integration',
          difficulty: 'medium',
          why: 'increment',
          acceptance: ['add one'],
          cases: [{ file, ...inc }],
          steps: [{ slot: 1, duty: 'developer', files: [file], goal: 'add one', after: [] }],
        }),
      }
    },
    async runNative({
      native,
    }: {
      native: { workspacePath: string; threadId: string; onThread: (arg1: string) => void }
    }) {
      assert.notEqual(native.workspacePath, root)
      if (calls) assert.equal(native.threadId, 'python-repair')
      native.onThread('python-repair')
      await writeFile(
        path.join(native.workspacePath, file),
        ++calls === 1 ? 'def inc(n): return n' : 'def inc(n): return n+1'
      )
      return { status: 'succeeded', summary: 'implemented' }
    },
  }
  const { request, desktopProject, input, restart } = await fixture(t, null, {
    localAgents: [agent],
    pythonExecutable,
  })
  assert.equal((await desktopProject({ action: 'inspect', root })).candidates[0].modes[0].blocked, undefined)
  const { task } = await request(
    tasks,
    {
      ...input,
      mode: 'smart',
      workspacePath: root,
      planning: {
        engineering: true,
        adapter: 'python',
        native: true,
        generateTests: true,
        files: [file],
        minFunctionCases: 1,
      },
      selection: { candidates: ['author'] },
      team: { mode: 'fixed', roles: { author: 'developer' }, size: 1, parallelism: 1, alternates: [] },
      automation: { maxReworks: 2, autoDeliver: true },
      budgets: { maxCalls: 8 },
    },
    201
  )
  const route = `${tasks}/${task.id}`
  const proposal = await waitFor(request, route, 'awaiting_approval')
  const { planHash, planVersion, project } = proposal.orchestration
  assert.deepEqual(project.adapter, { version: 1, id: 'python', mode: 'functions' })
  await restart()
  const plan = (await request(route)).task
  await desktopProject({
    action: 'approval',
    id: task.id,
    body: {
      expectedUpdatedAt: plan.updatedAt,
      idempotencyKey: 'grant',
      decision: 'approve',
      gate: 'plan',
      planHash,
      planVersion,
    },
  })
  const { orchestration: s } = await waitFor(request, route, 'awaiting_merge_approval', 30000)
  assert.equal(calls, 2)
  assert.equal(s.buildResult.status, 'passed')
  assert.equal(s.testResult.status, 'passed')
  assert.equal(s.policy.automation.autoDeliver, false)
  assert.equal(s.testResult.testHash, s.project.suite.hash)
  assert.deepEqual(
    s.evidence
      .filter(
        (e: { adapter?: { id: string }; validity: string }) =>
          e.adapter?.id === 'python' && e.validity === 'valid'
      )
      .map((e: { status: string }) => e.status),
    ['passed', 'passed']
  )
  assert.ok(
    s.evidence.some(
      (e: { adapter?: { id: string }; status: string; validity: string }) =>
        e.adapter?.id === 'python' && e.status === 'failed' && e.validity === 'superseded'
    )
  )
  const approve = { type: 'approval', gate: 'merge', decision: 'approve', subjectHash: s.subjectHash }
  const ctx = {
    actor: 'desktop',
    subjectHash: s.subjectHash,
    acceptanceDefHash: s.evidence.at(-1).acceptanceDefHash,
  }
  assert.equal(required(transition(s, approve, ctx), 'transition').status, 'completed')
  for (const gate of ['build', 'node_test']) {
    for (const adapter of [
      undefined,
      { ...project.adapter, id: 'node' },
      { ...project.adapter, version: 2 },
      { ...project.adapter, mode: 'live' },
    ]) {
      const evidence = s.evidence.map((e: { gateId: string }) => (e.gateId === gate ? { ...e, adapter } : e))
      assert.throws(() => transition({ ...s, evidence }, approve, ctx), { code: 'GATE_PENDING' })
    }
  }
  assert.equal(await readFile(path.join(root, file), 'utf8'), 'def inc(n): return 0')
})
