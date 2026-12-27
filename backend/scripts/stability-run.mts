import type { Invocation, Ledger, BrowserCase } from './verification-evidence.mts'
import { evidence as readEvidence } from './verification-evidence.mts'
// Sequential, opt-in real providers. No resume or operator approval path.
import { verificationRoot } from './verification-temp.mts'
import { existsSync } from 'node:fs'
import { directoryCase } from './stability-directory.mts'
import { stopAt, restartSeries } from './stability-series.mts'
import { root, scenarios as standard, contract } from './stability-projects.mts'
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { bailianResources } from '../src/orchestration/ledger.mts'
import { readFile, writeFile, mkdir, cp, mkdtemp, readdir } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { verificationBrowser } from './verification-browser.mts'
import { spawnSync, execFileSync } from 'node:child_process'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'

const series = ['--series', '--series-check', '--series-one'].includes(process.argv[2])
type Scenario = ((typeof standard)[keyof typeof standard] | typeof directoryCase) & {
  test?: string
  tests?: string
  live?: { web: string; route: string }
  scopes?: string[][]
  python?: boolean
  dependencies?: string
  directoryOps?: { from: string; to: string }[]
}
const scenarios: Record<string, Scenario> = series ? { directory: directoryCase, ...standard } : standard
const cat = 'neko:gemini-4-neon-medium',
  maxWallMs = 1200000
const budgets = {
  maxIntegrationTokens: series ? 180000 : 128000,
  maxCalls: series ? 40 : 32,
  maxWallMs,
  maxCost: { currency: 'CNY', amount: series ? 0.5 : 0.35 },
}
const team = {
  mode: 'fixed',
  size: 3,
  parallelism: 2,
  roles: { dsh: 'developer', [cat]: 'frontend', codex: 'integrator' },
  alternates: [],
}
const automation = { maxReworks: 2, autoDeliver: false }
const pythonExecutable = process.env.NEKO_TEST_PYTHON
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const json = (file: string, value: unknown) => writeFile(file, JSON.stringify(value, null, 2))
async function fingerprint(folder: string, excludeDeps = false) {
  const entries: Record<string, string> = {}
  async function walk(prefix: string) {
    for (const item of (await readdir(path.join(folder, prefix), { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name)
    )) {
      const file = prefix + item.name
      assert(!item.isSymbolicLink(), file)
      if (excludeDeps && file === 'node_modules') continue
      if (item.isDirectory()) await walk(`${file}/`)
      else entries[file] = sha(await readFile(path.join(folder, file)))
    }
  }
  await walk('')
  return entries
}
const harness = JSON.stringify({ private: true, scripts: { serve: 'node ../stock.cjs' } })
async function version() {
  const code: Record<string, string> = {}
  for (const dir of ['backend/src', 'backend/scripts']) {
    for (const [file, hash] of Object.entries(await fingerprint(path.join(root, dir))))
      if (file.endsWith('.mts')) code[`${dir}/${file}`] = hash
  }
  for (const file of [
    'backend/package.json',
    'desktop/browserAcceptance.mts',
    'desktop/scripts/cloudwave-browser.mts',
    'desktop/visualProbe.mts',
    'frontend/node_modules/typescript/lib/tsc.js',
    'frontend/node_modules/typescript/lib/_tsc.js',
  ]) {
    code[file] = sha(await readFile(path.join(root, file)))
  }
  return sha(
    JSON.stringify({
      code,
      team,
      budgets,
      automation,
      scenarios,
      harness,
      pythonExecutable,
      node: process.version,
    })
  )
}
async function snapshot() {
  const sources: Record<string, { sha256: string; files: number; deps?: string }> = {}
  for (const [name, spec] of Object.entries(scenarios)) {
    const target = path.join(root, spec.source)
    if (spec.python)
      assert.match(
        await readFile(path.join(target, 'packaging/__init__.py'), 'utf8'),
        /__version__ = "24\.2"/
      )
    else
      assert.equal(
        JSON.parse(await readFile(path.join(target, 'package.json'), 'utf8')).version,
        spec.version
      )
    const files = await fingerprint(target)
    for (const f of spec.files) assert.equal(!!files[f], !!spec.directoryOps && !f.startsWith('engine/'))
    for (const f of spec.references) assert(files[f])
    sources[name] = { sha256: sha(JSON.stringify(files)), files: Object.keys(files).length }
    if (spec.dependencies)
      sources[name].deps = sha(JSON.stringify(await fingerprint(path.join(root, spec.dependencies))))
  }
  assert(pythonExecutable && path.isAbsolute(pythonExecutable))
  return {
    id: await version(),
    started: new Date(),
    node: process.version,
    python: execFileSync(pythonExecutable, ['-I', '--version'], { encoding: 'utf8' }).trim(),
    team,
    budgets,
    automation,
    scenarios,
    sources,
  }
}
if (['--preflight', '--series-check'].includes(process.argv[2])) {
  console.log((await snapshot()).sources)
  process.exit(0)
}
if (['--live', '--series'].includes(process.argv[2])) {
  const freeze = await snapshot()
  const batch = await mkdtemp(path.join(verificationRoot, series ? 'series-' : 'v2310-'))
  console.log(batch, freeze.id)
  await json(path.join(batch, 'freeze.json'), freeze)
  const log = []
  for (const name of Object.keys(scenarios)) {
    assert.equal(await version(), freeze.id)
    const dir = path.join(batch, name)
    const start = new Date()
    const run = (script: string, args: string[]) =>
      spawnSync(process.execPath, [path.join(import.meta.dirname, `${script}.mts`), ...args], {
        stdio: 'inherit',
        windowsHide: true,
      })
    const result = run('stability-run', [series ? '--series-one' : '--one', batch, name])
    const interrupted = series && existsSync(path.join(dir, 'interrupted.json'))
    let restored = false
    if (interrupted) {
      try {
        assert(result.signal === 'SIGKILL' || (process.platform === 'win32' && result.status !== 0))
        await restartSeries({
          dir,
          name,
          spec: scenarios[name],
          source: path.join(root, scenarios[name].source),
          fingerprint,
        })
        restored = true
      } catch (e) {
        console.error('recovery audit', name, String(e instanceof Error ? e.message : e).slice(0, 500))
      }
    }
    const code = series ? Number(!restored) : result.status
    const metrics = run('cloudwave-report', [dir])
    const check =
      code === 0 ? (scenarios[name].directoryOps ? 0 : run('stability-check', [dir, name]).status) : null
    assert.equal(await version(), freeze.id)
    log.push({
      name,
      start,
      end: new Date(),
      code,
      metrics: metrics.status,
      check,
      ...(series && { interrupted, restored, signal: result.signal, exit: result.status }),
    })
    await json(path.join(batch, 'runs.json'), log)
    if (code !== 0 || metrics.status !== 0 || check !== 0) process.exitCode = 1
  }
  assert.deepEqual((await snapshot()).sources, freeze.sources)
  await json(path.join(batch, 'sealed.json'), { id: freeze.id, log })
  process.exit(process.exitCode ?? 0)
}
assert.equal(process.argv[2], series ? '--series-one' : '--one')
const [, , , batch, name] = process.argv
assert(Object.hasOwn(scenarios, name) && path.dirname(batch) === verificationRoot)
const freeze = JSON.parse(await readFile(path.join(batch, 'freeze.json'), 'utf8'))
assert.equal(await version(), freeze.id)
const spec = scenarios[name],
  { files, references } = spec,
  command = spec.directoryOps ? spec.brief : contract(spec)
const source = path.join(root, spec.source),
  dir = path.join(batch, name),
  site = path.join(dir, 'site')
console.log(name)
await mkdir(dir)
const upstream = await fingerprint(source)
assert.equal(sha(JSON.stringify(upstream)), freeze.sources[name].sha256)
await cp(source, site, { recursive: true })
assert.deepEqual(await fingerprint(site), upstream)
if (spec.dependencies) {
  await mkdir(path.join(site, 'harness'))
  await writeFile(path.join(site, 'harness/package.json'), harness, { flag: 'wx' })
  await cp(path.join(root, spec.dependencies), path.join(site, 'node_modules'), { recursive: true })
  assert.equal(
    sha(JSON.stringify(await fingerprint(path.join(site, 'node_modules')))),
    freeze.sources[name].deps
  )
}
if (spec.test) {
  assert(typeof spec.tests === 'string')
  await writeFile(path.join(site, spec.test), spec.tests, { flag: 'wx' })
}
const original = await fingerprint(site, true)
await json(path.join(dir, 'baseline.json'), { name, original })
const viewer = verificationBrowser(root)
const resources = await bailianResources(process.env)
if (!resources?.direct) throw Error('Bailian unavailable')
const api = createOrchestrationApi({
  dataFile: path.join(dir, 'tasks.json'),
  broadcast() {},
  resources,
  pythonExecutable,
  onWriteback: series ? stopAt(dir, name) : undefined,
  browser: spec.live ? viewer.browser : undefined,
  env: { NEKO_CODEX_ENABLED: '1', NEKO_AGY_ENABLED: '1' },
})
const base = '/api/orchestration/tasks'
async function req(url: string, body?: Record<string, unknown>) {
  const r = await api.handle(body ? 'POST' : 'GET', url, body)
  if (r.status >= 400) throw Error(`${r.body.code} ${r.body.error}`)
  return readEvidence(r.body)
}

try {
  await api.start()
  await req('/api/orchestration/registry')
  const { task } = await req(base, {
    title: name + (series ? ' v2.4.3' : ' v2.3.10'),
    command,
    workspacePath: site,
    mode: 'smart',
    idempotencyKey: randomUUID(),
    planning: spec.directoryOps
      ? {
          engineering: true,
          native: true,
          files: files.filter((f) => !f.includes('/')),
          directoryOps: spec.directoryOps,
          references,
          test: spec.test,
        }
      : {
          engineering: true,
          native: true,
          generateTests: true,
          files,
          references,
          live: spec.live,
          python: spec.python,
          minFunctionCases: spec.live ? undefined : 2,
        },
    team,
    selection: { candidates: ['dsh', cat, 'codex'], preferred: ['codex'] },
    automation,
    budgets,
    unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] },
  })
  const route = `${base}/${task.id}`

  let last = '',
    granted = false,
    approved = false,
    merged = false
  for (let i = 0; i < 1300; i++) {
    await delay(1000)
    const { task: t } = await req(route),
      s = t.orchestration
    const calls = s.invocations.map((c: Invocation) => ({
      agent: c.agentId,
      kind: c.kind,
      status: c.status,
      reason: c.reason,
      usage: c.usage,
      resumed: c.native?.resumed,
      totals: c.native?.totals,
      events: c.activity?.length,
    }))
    const status = JSON.stringify([s.status, s.blockedReason, s.failureReason, calls.length, calls.at(-1)])
    if (status !== last) {
      console.log(status)
      last = status
      const ledger = (await req(`${route}/ledger`)).ledger.map(
        ({
          agentId,
          phase,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          cacheReadTokens,
          estimatedCny,
        }: Ledger) => ({
          agentId,
          phase,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          cacheReadTokens,
          estimatedCny,
        })
      )
      await writeFile(
        path.join(dir, 'report.json'),
        JSON.stringify(
          {
            status: s.status,
            calls,
            ledger,
            assignments: s.assignments,
            tests: s.testResult,
            repairs: s.repairs,
            plan: s.plan,
            suite: s.project?.suite,
          },
          null,
          2
        )
      )
    }
    const body = { expectedUpdatedAt: t.updatedAt, idempotencyKey: randomUUID() }
    if (s.status === 'awaiting_approval' && !granted) {
      await req(`${route}/grants`, {
        ...body,
        reason: '跨项目真实工具验收',
        kind: 'unknown_quota',
        providerId: 'bailian',
        connection: resources.accounts[0],
        resourceKeys: [resources.direct.modelId],
        limits: { maxCalls: series ? 22 : 12, maxWallMs },
        expiresAt: new Date(Date.now() + maxWallMs).toISOString(),
      })
      granted = true
      continue
    }

    if (s.status === 'awaiting_approval' && !approved) {
      const cases = s.project?.suite?.cases ?? []
      assert(s.planning.native && t.workspacePath === site)
      assert.deepEqual([...s.project.files].sort(), [...files].sort())
      assert.deepEqual([...s.project.references].sort(), [...references].sort())
      assert.equal(s.plan.nodes.length, 3)
      for (const n of s.plan.nodes) {
        const i = spec.scopes ? s.plan.nodes.indexOf(n) : files.indexOf(n.writeScope[0])
        assert(i >= 0)
        assert.deepEqual(n.writeScope.slice().sort(), (spec.scopes?.[i] ?? [files[i]]).slice().sort())
        assert.equal(s.assignments[n.id], ['dsh', cat, 'codex'][i])
      }
      if (spec.directoryOps) {
        assert.equal(s.project.test, spec.test)
        assert.deepEqual(
          s.project.directoryOps.map(({ from, to }: { from: string; to: string }) => ({ from, to })),
          spec.directoryOps
        )
        assert(
          s.project.fileOps.every(
            (op: { kind: string; owner: string }) => op.kind === 'rename' && op.owner === 'work1'
          )
        )
      } else
        assert(
          spec.live
            ? cases.length >= 3 &&
                cases.every((c: BrowserCase) => c.kind === 'browser' && c.file === files[1]) &&
                cases.some((c: BrowserCase) => c.input.length) &&
                s.project.live.web.key === spec.live.web
            : s.project.suite.complete &&
                cases.every((c: BrowserCase) => c.kind === 'call') &&
                files.every((f: string) => cases.filter((c: BrowserCase) => c.file === f).length >= 2)
        )
      assert.deepEqual(await fingerprint(site, true), original)
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: {
          ...body,
          ...(spec.directoryOps && { confirmFileOps: true }),
          gate: 'plan',
          decision: 'approve',
          planHash: s.planHash,
          planVersion: s.planVersion,
        },
      })
      approved = true
      continue
    }
    if (s.status === 'awaiting_merge_approval' && !merged) {
      assert(
        approved &&
          t.workspacePath === site &&
          s.testResult?.status === 'passed' &&
          (spec.live ? s.projectRun : s.buildResult)?.status === 'passed'
      )
      if (spec.directoryOps) assert.equal(s.testResult.tests, 5)
      if (spec.live) {
        const views: { width: number; requests: { method: string; status: number }[] }[] =
          s.testResult.screenshots
        assert.equal(views.length, 2 * s.project.suite.cases.length)
        for (const width of [390, 1280]) {
          const calls = views.filter((v) => v.width === width).flatMap((v) => v.requests)
          assert(
            calls.some((c) => c.method === 'GET' && c.status === 200) &&
              calls.some((c) => c.method === 'POST' && c.status === 201)
          )
        }
      }
      assert.deepEqual(await fingerprint(site, true), original)
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: {
          ...body,
          ...(spec.directoryOps && { confirmFileOps: true }),
          gate: 'merge',
          decision: 'approve',
          subjectHash: s.subjectHash,
          planVersion: s.planVersion,
          planHash: s.planHash,
        },
      })
      merged = true
      continue
    }
    if (s.status === 'completed' && merged) break
    if (['blocked', 'failed', 'cancelled', 'needs_revision', 'paused'].includes(s.status)) {
      console.log(s.testResult?.detail?.slice(0, 350))
      process.exitCode = 1
      break
    }
    if (approved && s.status === 'awaiting_approval') throw Error('Reapproval required')
    if (i === 1299) throw Error('Timeout')
  }

  assert.deepEqual(await fingerprint(source), upstream)
  const snapshot = await fingerprint(site, true)
  if (merged) assert.deepEqual(Object.keys(snapshot).sort(), [...Object.keys(original), ...files].sort())
  for (const [f, h] of Object.entries(original)) assert.equal(snapshot[f], h)
  await writeFile(path.join(dir, 'after.json'), JSON.stringify(snapshot, null, 2))
} finally {
  try {
    api.close()
  } finally {
    await viewer.close()
  }
}
