import { required } from '../required.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, readFile, writeFile, rename, symlink, readdir, rm } from 'node:fs/promises'
import { checkEnvironment } from './environment.mjs'
import { resolveScripts } from './projectScripts.mjs'
import { inspectProject } from './projectInspection.mjs'
import { hostTools } from './hostTools.mjs'
import { fixture, tasks, waitFor } from './fixture.mjs'

const py = process.env.NEKO_TEST_PYTHON
const has = (report: { checks: { code: string; status: string }[] }, code: string, status?: string) =>
  report.checks.some((row) => row.code === code && (!status || row.status === status))
async function setup(t: import('node:test').TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-env-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const put = async (file: string, text: string | object) => {
    const dest = path.join(root, file)
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, typeof text === 'string' ? text : JSON.stringify(text))
  }
  const run = (project: Parameters<typeof checkEnvironment>[0]['project'], ctx = {}) =>
    checkEnvironment({ root, project, browser: true, ...ctx })
  const live = async (choice: { web: string; build?: string[] } = { web: 'package.json#dev' }) => ({
    files: [],
    live: await resolveScripts(root, choice, {}),
  })
  return { root, put, run, live }
}

test('preflight / snapshot verifies embedded TS runner, build and required test, without running project code', async (t) => {
  const { root, put, run } = await setup(t)
  await put('package.json', {
    engines: { node: '<1' },
    dependencies: { unneeded: '1' },
    scripts: { test: 'exit 1' },
  })
  const project = { files: ['index.ts'], test: 'suite.test.mjs' }
  assert.ok(has(await run(project), 'MISSING_INPUT', 'blocked'))
  await put(project.test, "throw Error('must never run during preflight')")
  const report = await run(project)
  assert.equal(report.status, 'ready', JSON.stringify(report))
  for (const code of ['NODE_TEST', 'ESBUILD', 'TEST_FILE']) assert.ok(has(report, code, 'ready'))
  assert.ok(!JSON.stringify(report).includes(root.replaceAll('\\', '\\\\')))
  const external = await run({
    ...project,
    source: { 'index.ts': "import {x} from 'external-private-module'" },
  })
  assert.ok(has(external, 'EXTERNAL_IMPORTS', 'warning'))
  assert.ok(!JSON.stringify(external).includes('external-private-module'))
  await assert.rejects(run(project, { signal: AbortSignal.abort() }), { name: 'AbortError' })
})

test('preflight / npm validates hoisted scoped packages, engines, hooks and chained commands without installing or spawning scripts', async (t) => {
  const { root, put, run, live } = await setup(t)
  const pkg = {
    engines: { node: '>=16' },
    scripts: {
      build: 'npm run compile && node output.mjs',
      compile: 'node build.mjs',
      predev: 'node guard.mjs',
      dev: 'node serve.mjs',
    },
    dependencies: { '@test/tools': '^2.0.0' },
    optionalDependencies: { maybe: '1' },
    devDependencies: { docs: '1' },
  }
  await put('web/package.json', pkg)
  await put('web/build.mjs', "import {writeFileSync} from 'node:fs';writeFileSync('ran','bad')")
  await put('web/output.mjs', 'throw Error()')
  await put('web/serve.mjs', 'throw Error()')
  const choice = { web: 'web/package.json#dev', build: ['web/package.json#build'] }
  const project = await live(choice)
  const bad = await run(project)
  assert.ok(has(bad, 'MISSING_DEPENDENCY', 'blocked'))
  assert.ok(has(bad, 'COMMAND_MISSING', 'blocked'))
  assert.ok(has(bad, 'MISSING_DEV_DEPENDENCY', 'warning'))
  await put('web/guard.mjs', 'throw Error()')
  await put('node_modules/@test/tools/package.json', { version: '1.3.1' })
  const mismatch = await run(project)
  assert.ok(has(mismatch, 'VERSION_MISMATCH', 'warning'))
  await put('node_modules/@test/tools/package.json', { version: '2.3.1' })
  await put('web/node_modules/docs/package.json', { version: '1.0.0' })
  const good = await run(project)
  assert.equal(good.status, 'ready', JSON.stringify(good))
  assert.equal(good.checks.filter((c) => c.code === 'COMMAND_READY').length, 2)
  assert.ok(!(await readdir(path.join(root, 'web'))).includes('ran'))
  await put('web/package.json', { ...pkg, engines: { node: '<1.0.0' } })
  assert.ok(has(await run(project), 'WORKSPACE_CHANGED', 'blocked'))
  assert.ok(has(await run(await live(choice)), 'ENGINE_RANGE', 'blocked'))
})

test('preflight / never executes project binaries, ignores symlinks and reports unresolved commands without exposing arguments', async (t) => {
  const { root, put, run, live } = await setup(t)
  const secret = 'sensitive-test-value'
  await put('package.json', {
    scripts: { dev: `not-a-neko-binary --token ${secret}`, build: 'node script.mjs && echo $HOME' },
  })
  await put('tools/node.exe', 'invalid')
  assert.equal(hostTools(root).regular(path.join(root, 'tools/node.exe')), undefined)
  const project = await live({ web: 'package.json#dev', build: ['package.json#build'] })
  const bad = await run(project)
  assert.ok(has(bad, 'COMMAND_MISSING', 'blocked'))
  assert.ok(has(bad, 'COMMAND_UNCERTAIN', 'warning'))
  assert.ok(!JSON.stringify(bad).includes(secret))
  const other = await setup(t)
  await other.put(`not-a-neko-binary${process.platform === 'win32' ? '.cmd' : ''}`, 'must-not-run')
  await mkdir(path.join(root, 'node_modules'))
  await symlink(
    other.root,
    path.join(root, 'node_modules/.bin'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  assert.ok(has(await run(project), 'COMMAND_MISSING', 'blocked'))
  await put('package.json', { scripts: { dev: 'npm run recurse', recurse: 'npm run dev' } })
  assert.ok(has(await run(await live()), 'COMMAND_MISSING', 'blocked'))
})

test('preflight / Python checks isolated runtime and unconfirmed imports without importing the project', {
  skip: !py,
}, async (t) => {
  const { put, run, root } = await setup(t)
  const project = {
    python: true,
    files: ['example.py'],
    source: { 'example.py': 'import math\nraise RuntimeError("not executed")' },
  }
  await put('example.py', project.source['example.py'])
  assert.equal((await run(project, { pythonExecutable: py })).status, 'ready')
  await put('requirements.txt', 'https://private:password@example.invalid/')
  const report = await run(project, { pythonExecutable: py })
  assert.ok(has(report, 'PYTHON_ISOLATED', 'warning'))
  assert.doesNotMatch(JSON.stringify(report), /password|example.invalid/)
  for (const pythonExecutable of [
    undefined,
    'python',
    path.join(root, 'example.py'),
    path.join(root, 'missing.exe'),
  ])
    assert.ok(has(await run(project, { pythonExecutable }), 'PYTHON_UNAVAILABLE', 'blocked'))
  await put('python.exe', 'invalid')
  assert.equal(hostTools(root).regular(path.join(root, 'python.exe')), undefined)
})

test('preflight / Python reads version declarations as data only and never includes project metadata', {
  skip: !py,
}, async (t) => {
  const { run, put } = await setup(t)
  const check = () => run({ python: true, files: ['calc.py'] }, { pythonExecutable: py })
  const write = (range: string) =>
    put('pyproject.toml', `[project]\nname="not-in-report"\nrequires-python="${range}"\n`)
  const first = await check()
  assert.equal(first.status, 'ready')
  const [major, minor] = required(
    first.checks.find((c) => c.code === 'PYTHON'),
    'find'
  )
    .label.split(' ')[1]
    .split('.')
    .map(Number)
  await write('>=3.0, <4')
  const report = await check()
  assert.ok(!JSON.stringify(report).includes('not-in-report'))
  if (major === 3 && minor < 11) {
    assert.equal(report.status, 'warning') // no built-in tomllib
    return
  }
  assert.ok(has(report, 'PYTHON_RANGE', 'ready'))
  await write(`==${major}.${minor}.*`)
  assert.ok(has(await check(), 'PYTHON_RANGE', 'ready'))
  await write(`!=${major}.${minor}.*`)
  assert.ok(has(await check(), 'PYTHON_RANGE', 'blocked'))
  await write('>=99.0')
  assert.ok(has(await check(), 'PYTHON_RANGE', 'blocked'))
  await write('private-string')
  const unknown = await check()
  assert.ok(has(unknown, 'PYTHON_RANGE', 'warning'))
  assert.ok(!JSON.stringify(unknown).includes('private-string'))
})

test('preflight / excluded project PATH entries cannot satisfy Git and detection-only tools are never executed', async (t) => {
  const { root, put, run } = await setup(t)
  const before = process.env.PATH
  // Simulate a PATH-only host even when the suite also runs real compiler cases.
  const overrides = ['GO', 'RUSTC', 'RUSTDOC', 'CARGO'].map(
    (k) => [`NEKO_${k}_EXECUTABLE`, process.env[`NEKO_${k}_EXECUTABLE`]] as const
  )
  const ext = process.platform === 'win32' ? '.exe' : ''
  for (const name of ['go', 'cargo', 'rustc', 'rustdoc', 'git']) await put(`tools/${name}${ext}`, 'untrusted')
  await put('go.mod', 'module demo')
  await put('rust/Cargo.toml', '[package]')
  try {
    for (const [key] of overrides) delete process.env[key]
    process.env.PATH = path.join(root, 'tools')
    const info = await inspectProject(root)
    assert.equal(info.type, 'mixed')
    assert.deepEqual(
      info.candidates.flatMap((c) => c.tools),
      ['go', 'cargo', 'rustc', 'rustdoc'].map((name) => ({ name, located: false }))
    )
    assert.equal(hostTools(root).find('git'), undefined)
    assert.ok(has(await run({ files: ['one.js'] }, { native: true }), 'GIT_FALLBACK', 'warning'))
  } finally {
    process.env.PATH = before
    for (const [key, value] of overrides) if (value !== undefined) process.env[key] = value
  }
})

test('preflight / host capability cannot be forged via preview, and desktop and HTTP agree', async (t) => {
  const { request, desktopProject, input } = await fixture(t)
  const planning = {
    adapter: 'python',
    files: ['a.py'],
    pythonExecutable: py,
    environment: { status: 'ready' },
  }
  const route = 'orchestration/project/environment'
  const report = await request(route, { workspacePath: input.workspacePath, planning })
  assert.ok(has(report, 'PYTHON_UNAVAILABLE', 'blocked'))
  const response = await desktopProject({ action: 'environment', root: input.workspacePath, body: planning })
  assert.deepEqual(report.checks, response.checks)
  await request(route, { workspacePath: input.workspacePath, planning: { adapter: 'cargo' } }, 400)
  await request(route, { workspacePath: input.workspacePath, planning: { live: { web: 'echo hi' } } }, 400)
  await request(route, { workspacePath: input.workspacePath, planning: { test: '../bad.mjs' } }, 400)
})

test('preflight / missing dependencies stop planning, approval and subsequent waves. Repair and restart continue without replay', async (t) => {
  const { root, put } = await setup(t)
  const dependency = 'node_modules/app-lib/package.json'
  const remove = () => rename(path.join(root, dependency), path.join(root, 'hold.json'))
  const restore = () => rename(path.join(root, 'hold.json'), path.join(root, dependency))
  await put('package.json', { scripts: { serve: 'node serve.mjs' }, dependencies: { 'app-lib': '^1.0.0' } })
  await put(
    'serve.mjs',
    "import {createServer} from 'node:http';createServer((_,res)=>res.end('ok')).listen(+process.env.PORT,process.env.HOST)"
  )
  const output = (path: string, content: string) => ({ tool: 'write', path, content, done: true })
  const plan = {
    strategy: 'team',
    deliverable: 'project',
    taskType: 'integration',
    difficulty: 'medium',
    why: 'check user interface',
    acceptance: ['show ok'],
    steps: [
      { slot: 1, duty: 'developer', goal: 'provide data', files: ['data.mjs'], after: [] },
      { slot: 1, duty: 'developer', goal: 'render page', files: ['index.html'], after: [1] },
    ],
    cases: [
      {
        criterion: 1,
        title: 'shows data',
        kind: 'browser',
        file: 'index.html',
        input: '[]',
        expected: '[["text","h1","ok"]]',
      },
    ],
  }
  const calls: unknown[] = []
  const agent = {
    agentId: 'writer',
    modelId: 'writer',
    health: { status: 'available' },
    capabilities: { tags: ['text'] },
    async run({ kind, nodeId }: { kind: string; nodeId: string }) {
      calls.push(kind === 'planner' ? 'plan' : nodeId)
      if (nodeId === 'work1') await remove()
      const result =
        kind === 'planner'
          ? plan
          : nodeId === 'work1'
            ? output('data.mjs', 'export const value="ok";')
            : output('index.html', '<h1>ok</h1>')
      return { status: 'succeeded', summary: JSON.stringify(result) }
    },
  }
  const browser = async () => ({ jpeg: Buffer.from('fixture'), issues: [] })
  const { request, desktopProject, input, restart } = await fixture(t, null, {
    localAgents: [agent],
    browser,
  })
  const body = {
    ...input,
    mode: 'smart',
    workspacePath: root,
    planning: {
      engineering: true,
      live: { web: 'package.json#serve' },
      proposeFiles: true,
      generateTests: true,
    },
    team: { mode: 'fixed', size: 1, parallelism: 1, roles: { writer: 'developer' } },
    selection: { candidates: ['writer'] },
    automation: { maxReworks: 1, autoDeliver: false },
    budgets: { maxCalls: 8 },
  }
  const failure = await request(tasks, body, 409)
  assert.equal(failure.code, 'ENVIRONMENT_BLOCKED')
  assert.ok(has(failure.environment, 'MISSING_DEPENDENCY'))
  assert.deepEqual(calls, [])
  await put(dependency, { version: '1.0.1' })
  const { task } = await request(tasks, body, 201)
  const route = `${tasks}/${task.id}`
  const proposed = await waitFor(request, route, 'awaiting_approval', 15000)
  const approve = () =>
    desktopProject({
      action: 'approval',
      id: task.id,
      body: {
        expectedUpdatedAt: proposed.updatedAt,
        idempotencyKey: 'grant',
        gate: 'plan',
        planHash: proposed.orchestration.planHash,
        planVersion: 1,
        decision: 'approve',
      },
    })
  await remove()
  assert.equal((await request(`${route}/environment`)).status, 'blocked')
  await assert.rejects(approve(), { code: 'ENVIRONMENT_BLOCKED' })
  assert.deepEqual(calls, ['plan'])
  await restore()
  assert.equal((await request(`${route}/environment`)).status, 'ready')
  await approve()
  const paused = await waitFor(request, route, 'paused', 20000)
  assert.equal(paused.orchestration.environment.status, 'blocked')
  assert.deepEqual(calls, ['plan', 'work1'])
  assert.equal((await request(`${route}/ledger`)).ledger.length, 2)
  await restore()
  await restart()
  const current = (await request(route)).task
  await request(`${route}/resume`, { expectedUpdatedAt: current.updatedAt, idempotencyKey: 'resume' })
  const ready = await waitFor(request, route, 'awaiting_merge_approval', 30000)
  assert.equal(ready.orchestration.environment.status, 'ready')
  assert.deepEqual(calls, ['plan', 'work1', 'work2'])
  assert.equal(ready.orchestration.projectRun.status, 'passed')
  assert.equal((await request(`${route}/ledger`)).ledger.length, 3)
  assert.equal(await readFile(path.join(root, dependency), 'utf8'), '{"version":"1.0.1"}')
})
