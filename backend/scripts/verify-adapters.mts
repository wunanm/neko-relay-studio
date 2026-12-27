// Offline integration checks. All test drivers exist only in candidate snapshots.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { generateSuite, generatedTestFile } from '../src/orchestration/generatedTests.mts'
import { inspectProject } from '../src/orchestration/projectInspection.mts'
import { projectAdapter } from '../src/orchestration/adapterCatalog.mts'
import { checkEnvironment } from '../src/orchestration/environment.mts'
import { resolveScripts } from '../src/orchestration/projectScripts.mts'
import { runAcceptance } from '../src/orchestration/projectAdapters.mts'
import { sha256 } from '../src/orchestration/workspace/manifest.mts'

const base = path.resolve(import.meta.dirname, '../..')
const pythonExecutable = process.env.NEKO_TEST_PYTHON
assert.ok(
  pythonExecutable && path.isAbsolute(pythonExecutable),
  'Set NEKO_TEST_PYTHON to the absolute path of the test interpreter'
)

async function verify(
  name: string,
  root: string,
  files: string[],
  probe: string,
  driver: string,
  rows: [string, unknown[]][]
) {
  const python = probe.endsWith('.py')
  const inspection = await inspectProject(root, {}, { pythonConfigured: true })
  assert.equal(inspection.type, python ? 'python' : 'node')
  const inputs = async () =>
    Object.fromEntries(
      await Promise.all(files.map(async (file) => [file, await readFile(path.join(root, file), 'utf8')]))
    )
  const source = await inputs()
  const initialProject = {
      engineering: true,
      python,
      files: [probe],
      references: files,
      source,
      test: generatedTestFile,
      baseline: { [probe]: null },
    },
    project: typeof initialProject & {
      adapter?: { id: string; version: number; mode: string }
      suite?: ReturnType<typeof generateSuite>
    } = initialProject
  project.adapter = projectAdapter(project)
  const state = { project, policy: { automation: {} }, documents: { [probe]: driver } }
  const check = async (wrong: boolean) => {
    const cases = rows.map(([value, answer], i) => ({
      file: probe,
      criterion: 1,
      title: `case ${i}`,
      kind: 'call',
      input: JSON.stringify(['probe', value]),
      expected: JSON.stringify(wrong && !i ? 'negative control' : answer),
    }))
    project.suite = generateSuite(cases, project, [1])
    if (!wrong) {
      const environment = await checkEnvironment({ root, project, native: true, pythonExecutable })
      assert.equal(environment.status, 'ready', JSON.stringify(environment))
      console.log(
        JSON.stringify({
          name,
          status: environment.status,
          checks: environment.checks.map((c) => [c.label, c.status]),
        })
      )
    }
    const run = await runAcceptance({ state, signal: AbortSignal.timeout(30000), pythonExecutable })
    assert(run.build && run.result?.cases)
    assert.equal(run.build.status, 'passed', JSON.stringify(run.build.failure))
    assert.equal(run.result.tests, rows.length)
    assert.equal(run.result.status, wrong ? 'failed' : 'passed', run.result.detail)
    assert.equal(
      run.result.cases.filter((r: { status: string }) => r.status === 'failed').length,
      wrong ? 1 : 0
    )
    assert.deepEqual(run.result.adapter, project.adapter)
    return { ...run, build: run.build, result: run.result }
  }
  const { build, result } = await check(false)
  await check(true)
  const hash = sha256(JSON.stringify(source))
  assert.equal(sha256(JSON.stringify(await inputs())), hash)
  console.log(
    JSON.stringify({
      name,
      adapter: project.adapter,
      compiler: build.compiler,
      inputs: files,
      hash,
      tests: result.tests,
      passed: result.status === 'passed',
      negativeControl: 'rejected',
      sources: 'unchanged',
    })
  )
}

// Read the local multi-command build and installed dependencies. No project
// command is run by this check. The production build is validated separately.
const frontend = path.join(base, 'frontend')
const live = await resolveScripts(frontend, { web: 'package.json#dev', build: ['package.json#build'] }, {})
const env = await checkEnvironment({ root: frontend, project: { live, files: [] }, browser: true })
assert.equal(env.status, 'ready', JSON.stringify(env))
assert.equal(env.checks.filter((c) => c.code === 'COMMAND_READY').length, 2)
console.log(
  JSON.stringify({
    name: 'Neko frontend',
    status: env.status,
    checks: env.checks.map((c) => [c.label, c.detail]),
  })
)
await verify(
  'Zod',
  path.resolve(process.argv[2] ?? path.join(base, 'frontend/node_modules/zod')),
  ['src/v4/core/regexes.ts'],
  'probe.ts',
  "import {email,ipv4} from './src/v4/core/regexes.ts';export function probe(s:string){return [email.test(s),ipv4.test(s)]}",
  [
    ['a@example.org', [true, false]],
    ['a@@example.org', [false, false]],
    ['127.0.0.1', [false, true]],
    ['300.1.1.1', [false, false]],
  ]
)
await verify(
  'PyPA packaging',
  path.resolve(process.argv[3] ?? path.join(base, 'desktop/build/verification/py')),
  ['packaging/__init__.py', 'packaging/version.py', 'packaging/_structures.py'],
  'probe.py',
  'from packaging.version import Version\n\ndef probe(s):\n    v=Version(s)\n    return [str(v),v.is_prerelease,v.is_postrelease,v>Version("1.9")]\n',
  [
    ['1.10', ['1.10', false, false, true]],
    ['v1.0RC1', ['1.0rc1', true, false, false]],
    ['1.9-2', ['1.9.post2', false, true, true]],
    ['1.9.dev1', ['1.9.dev1', true, false, false]],
  ]
)
