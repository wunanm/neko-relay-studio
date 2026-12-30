import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { required } from '../required.mts'
import { requestedAdapter } from './adapterCatalog.mts'
import { createCatTeam } from './drivers/antigravity/agent.mts'
import { checkEnvironment } from './environment.mts'
import { fixture, tasks, waitFor } from './fixture.mts'
import { authorizeNative, runNativeStep } from './native.mts'
import { memberPytestCommand, runPytest } from './pytest.mts'
import { preparePython, pythonPlan } from './pythonEnv.mts'
import { callFixture, stepFixture, taskFixture } from './sparseFixture.mts'
import { transition } from './workflow.mts'

const pythonExecutable = process.env.NEKO_TEST_PYTHON,
  pythonWheels = process.env.NEKO_TEST_WHEELS
const options = { skip: !pythonExecutable || !pythonWheels }
const signal = () => AbortSignal.timeout(110000)
const planning = {
  adapter: 'python',
  engineering: true,
  native: true,
  pytest: true,
  files: ['src/mathlib.py'],
}
async function scratch(t: import('node:test').TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'py-test-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 6 }))
  return root
}
test('pytest is explicit, scoped and never combined with writable test or bootstrap files', () => {
  assert.equal(requestedAdapter(planning, true), 'python')
  for (const file of [
    'conftest.py',
    'tests/helper.py',
    'src/test_other.py',
    'suite/x_test.py',
    'sitecustomize.py',
    'setup.py',
  ])
    assert.throws(() => requestedAdapter({ ...planning, files: [file] }, true), { code: 'INVALID_PYTEST' })
  for (const extra of [{ generateTests: true }, { adapter: 'node' }, { fileOps: [] }, { test: 'a.test.js' }])
    assert.throws(() => requestedAdapter({ ...planning, ...extra }, true), { code: 'INVALID_PYTEST' })
})

test(
  'preflight never loads project modules, rejects pip directives, stale plans and untrusted pools',
  options,
  async (t) => {
    const root = await scratch(t)
    const ctx = {
      root,
      pythonExecutable,
      pythonWheels,
      signal: signal(),
      project: { python: true, pytest: true },
    }
    await writeFile(path.join(root, 'sitecustomize.py'), 'open("leak.txt","w").close()')
    await writeFile(path.join(root, 'conftest.py'), 'open("leak.txt","w").close()')
    const req = path.join(root, 'requirements.txt')
    for (const line of [
      '--extra-index-url https://example.invalid',
      '-r other.txt',
      '-e .',
      'lib @ file:///tmp/project',
    ]) {
      await writeFile(req, line)
      await assert.rejects(pythonPlan(ctx), { code: 'PYTEST_REQUIREMENTS' })
    }
    await writeFile(req, 'pytest>=7')
    await assert.rejects(pythonPlan({ ...ctx, pythonWheels: root }), { code: 'PYTEST_WHEELS' })
    const report = await checkEnvironment(ctx)
    assert.equal(report.status, 'ready', JSON.stringify(report))
    await writeFile(req, 'pytest>=7\n# changed')
    const changed = await checkEnvironment({ ...ctx, project: { python: true, pytest: report.pytestPlan } })
    assert.equal(changed.checks[0].code, 'WORKSPACE_CHANGED')
    await writeFile(req, 'pytest==0.0.0')
    assert.equal((await checkEnvironment(ctx)).status, 'blocked')
    await assert.rejects(stat(path.join(root, 'leak.txt')), { code: 'ENOENT' })
    const plan = structuredClone(required(report.pytestPlan, 'pytest plan'))
    required(plan, 'plan').wheels[0].sha256 = 'invalid'
    await assert.rejects(preparePython({ ...ctx, plan }), { code: 'PYTEST_CHANGED' })
  }
)

test(
  'clean venv, src subprocess imports, pytest discovery, skips, collection failure and member self-check',
  options,
  async (t) => {
    const root = await scratch(t)
    const ctx = { root, pythonExecutable, pythonWheels, signal: signal() }
    const python = await preparePython({ ...ctx, plan: await pythonPlan(ctx) })
    t.after(() => python.dispose())
    const testFile = path.join(root, 'test_app.py')
    const run = async (code: string) => {
      await writeFile(testFile, code)
      return runPytest(python, root, ['src/app.py'], ctx.signal)
    }
    await mkdir(path.join(root, 'src'))
    await writeFile(path.join(root, 'src/app.py'), 'value=1')
    const body =
      'import pytest,sys,os,subprocess\n@pytest.mark.parametrize("n",[1,2])\ndef test_app(n):\n assert sys.prefix!=sys.base_prefix\n assert "NEKO_TEST_WHEELS" not in os.environ\n subprocess.check_call([sys.executable,"-c","import app;assert app.value==1"])\n'
    const passed = await run(body)
    assert.equal(passed.passed, 2, passed.detail)
    assert.equal(passed.status, 'passed')
    await memberPytestCommand(python, root)
    await writeFile(
      testFile,
      body +
        `
def test_private_scratch(tmp_path):
    import pathlib, tempfile
    local = pathlib.Path(tempfile.gettempdir())
    assert local.parent == pathlib.Path.cwd() and local.name.startswith(".neko-py-")
    assert local in tmp_path.parents
    (tmp_path / "fixture.txt").write_text("tmp")
`
    )
    await promisify(execFile)(python.python, ['-I', '-B', path.join(python.dir, 'check.py')], {
      cwd: root,
      windowsHide: true,
    })
    assert.deepEqual((await readdir(root)).sort(), ['src', 'test_app.py'])
    await assert.rejects(
      promisify(execFile)(python.python, ['-I', '-B', path.join(python.dir, 'check.py'), '--basetemp=bad'], {
        cwd: root,
        windowsHide: true,
      }),
      { code: 4 }
    )
    for (const code of [
      '',
      'import pytest\ndef test_skip(): pytest.skip()',
      'import unavailable_missing_module',
    ]) {
      const r = await run(code)
      assert.equal(r.status, 'failed')
      assert.equal(r.failure, undefined)
    }
    const expected = await run(
      'import pytest\ndef test_ok(): pass\n@pytest.mark.xfail\ndef test_x(): assert False'
    )
    assert.equal(expected.passed, 1)
    assert.equal(expected.xfailed, 1)
    assert.equal(expected.skipped, 1)
    const broken = await run('def test_one(): assert 1==2')
    assert.match(required(broken.failure, 'broken.failure').summary, /test_one/)
    await writeFile(path.join(root, 'src/app.py'), 'def bad(:')
    assert.deepEqual(required((await run('import app')).failure, 'value').paths, ['src/app.py'])
    assert.deepEqual((await readdir(root)).sort(), ['src', 'test_app.py'])
  }
)

test(
  'Agy in accept-edits mode delegates Python compilation and keeps failures attributable',
  options,
  async (t) => {
    const root = await scratch(t),
      home = await scratch(t),
      file = 'module.py'
    await writeFile(path.join(root, file), 'x=0')
    const ctx = { root, pythonExecutable, pythonWheels, signal: signal() }
    const initialProject = { pytest: await pythonPlan(ctx), files: [file], references: [] },
      project: typeof initialProject & { nativeBase?: Awaited<ReturnType<typeof authorizeNative>> } =
        initialProject
    const node = { id: 'a', dependsOn: [], writeScope: [file] }
    const task = {
      id: 'compile',
      workspacePath: root,
      orchestration: { plan: { nodes: [node] }, project, invocations: [], outputs: {} },
    }
    project.nativeBase = await authorizeNative(home, task, { baseline: {} }, {})
    const events: unknown[] = []
    let sent: string | undefined
    const cats = createCatTeam({
      detect: async () => ({ neko: true }),
      models: async () => cats.members.map((m) => ({ id: m.agentId })),
      quota: async () => ({ text: 'Gemini Models\tWeekly\t75%\tsoon\nGemini Models\tFive Hour\t80%\tsoon' }),
      async invoke({ handoffPrompt, workspacePath }) {
        sent = handoffPrompt
        await writeFile(path.join(workspacePath, file), 'def invalid(:')
        return { rawResponse: 'edited', usage: { input: 30, output: 4 } }
      },
    })
    const [agent] = cats.members
    const result = await runNativeStep({
      home,
      task: taskFixture(task),
      node: stepFixture(node),
      agent,
      pythonExecutable,
      pythonWheels,
      call: callFixture({ id: 'member', agentId: agent.agentId, modelId: agent.modelId }),
      request: { prompt: 'work', bindAccount: () => true, signal: ctx.signal },
      record(_session: unknown, event: unknown) {
        events.push(event)
      },
    })
    assert.match(required(sent, 'sent'), /禁止调用终端/)
    assert.doesNotMatch(required(sent, 'sent'), /check\.py/)
    assert.equal(result.reason, 'INVALID_SYNTAX')
    assert.equal(required(result.usage, 'result.usage').input, 30)
    assert.deepEqual(result.checks, [{ file, passed: false }])
    assert.deepEqual(events.at(-1), { kind: 'build', status: 'failed' })
    assert.equal(await readFile(path.join(root, file), 'utf8'), 'x=0')
  }
)

test(
  'pytest repair reuses the author thread, validates fresh B0 and binds actual receipts after restart',
  options,
  async (t) => {
    const root = await scratch(t),
      [file] = planning.files
    await mkdir(path.join(root, 'src'))
    await writeFile(path.join(root, file), 'def inc(n): return 0')
    const tests =
      'from mathlib import inc\nimport pytest\n@pytest.mark.parametrize("x",[0,-2,3])\ndef test_inc(x): assert inc(x)==x+1'
    await writeFile(path.join(root, 'test_inc.py'), tests)
    let calls = 0
    const agent = {
      agentId: 'author',
      modelId: 'sim',
      health: { status: 'available' },
      capabilities: { tags: ['text'] },
      async run() {
        return {
          status: 'succeeded',
          summary: JSON.stringify({
            strategy: 'team',
            deliverable: 'project',
            taskType: 'integration',
            difficulty: 'medium',
            why: 'increment',
            acceptance: ['add one'],
            steps: [{ slot: 1, duty: 'developer', files: [file], goal: 'add one', after: [] }],
          }),
        }
      },
      async runNative({
        native,
        prompt,
      }: {
        native: { workspacePath: string; threadId: string; onThread: (arg1: string) => void }
        prompt: string
      }) {
        assert.notEqual(native.workspacePath, root)
        if (calls) {
          assert.equal(native.threadId, 'py-repair')
          assert.match(prompt, /test_inc/)
        }
        native.onThread('py-repair')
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
      pythonWheels,
    })
    const maxWallMs = 240000
    const { task } = await request(
      tasks,
      {
        ...input,
        mode: 'smart',
        workspacePath: root,
        planning,
        selection: { candidates: ['author'] },
        team: { mode: 'fixed', roles: { author: 'developer' }, size: 1, parallelism: 1, alternates: [] },
        budgets: { maxCalls: 8, maxWallMs },
      },
      201
    )
    const route = `${tasks}/${task.id}`
    const proposal = await waitFor(request, route, 'awaiting_approval', 18000)
    const { planHash, planVersion, project } = proposal.orchestration
    assert.equal(project.adapter.mode, 'pytest')
    await restart()
    const plan = (await request(route)).task
    await desktopProject({
      action: 'approval',
      id: task.id,
      body: {
        expectedUpdatedAt: plan.updatedAt,
        idempotencyKey: 'approve',
        decision: 'approve',
        gate: 'plan',
        planHash,
        planVersion,
      },
    })
    // Under full-system emulation, another Python environment can still be
    // starting at 100 s. Observe the existing task budget with fewer HTTP polls.
    const emulated = process.env.NEKO_TEST_EMULATED === '1'
    const started = Date.now()
    const { orchestration: s } = await waitFor(
      request,
      route,
      'awaiting_merge_approval',
      emulated ? maxWallMs : 100000,
      emulated ? 250 : 15
    )
    t.diagnostic(`pytest repair reached merge approval in ${Date.now() - started} ms (emulated=${emulated})`)
    assert.equal(calls, 2)
    assert.equal(s.testResult.passed, 3)
    assert.equal(s.policy.automation.autoDeliver, false)
    assert.equal(s.repairs.length, 1)
    assert.equal(s.testResult.testHash, project.pytest.hash)
    assert.equal(s.evidence.find((e: { failures: number }) => e.failures === 3).validity, 'superseded')
    assert.equal(await readFile(path.join(root, 'test_inc.py'), 'utf8'), tests)
    assert.equal(await readFile(path.join(root, file), 'utf8'), 'def inc(n): return 0')
    const approval = { type: 'approval', gate: 'merge', decision: 'approve', subjectHash: s.subjectHash }
    const ctx = {
      actor: 'desktop',
      subjectHash: s.subjectHash,
      acceptanceDefHash: s.evidence.at(-1).acceptanceDefHash,
    }
    assert.equal(required(transition(s, approval, ctx), 'transition').status, 'completed')
    for (const patch of [
      { testHash: 'wrong' },
      { baselineHash: 'wrong' },
      { passed: 0 },
      { discovered: 4 },
      { collectionHash: '' },
    ]) {
      const evidence = s.evidence.map((e: { gateId: string }) =>
        e.gateId === 'node_test' ? { ...e, ...patch } : e
      )
      assert.throws(() => transition({ ...s, evidence }, approval, ctx), { code: 'GATE_PENDING' })
    }
  }
)
