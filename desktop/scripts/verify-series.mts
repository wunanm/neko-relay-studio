import { unpackTask } from '../../backend/src/orchestration/taskStorage.mts'
import { baselineBytes } from '../../backend/src/orchestration/workspace/baseline.mts'
// Read-only delivery audit. Run against the checkout or an installed app.
import { DatabaseSync } from 'node:sqlite'
import { readFile, writeFile, mkdir, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'
import { verificationBrowser } from '../../backend/scripts/verification-browser.mts'

const repo = path.resolve(import.meta.dirname, '../..'),
  batch = path.resolve(process.argv[2])
assert.equal(path.dirname(batch), verificationRoot)
assert(/^series-[\w-]+$/.test(path.basename(batch)))
const installed = !!process.argv[3],
  app = installed ? path.resolve(process.argv[3], 'resources/app') : repo
const out = path.join(repo, 'desktop/build/v243', path.basename(batch))
await mkdir(out, { recursive: true })
const mod = (file: string) =>
  import(pathToFileURL(path.join(app, 'backend/src/orchestration', `${file}.mjs`)).href)
const { verifyContributors, integratedFiles } = await mod('merge')
const { planDigest } = await mod('planner'),
  { integrationBuild } = await mod('moduleBuild')
const { testCandidate } = await mod('project'),
  { pythonCheck } = await mod('pythonCheck')
const { projectTree } = await mod('projectScripts'),
  { runProject } = await mod('runProject')
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'))
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const hash = (x: unknown) =>
  sha(
    JSON.stringify(x, (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]])
          )
        : v
    )
  )
const { id, log } = await json(path.join(batch, 'sealed.json')),
  freeze = await json(path.join(batch, 'freeze.json'))
assert.equal(freeze.id, id)
assert.deepEqual(
  log.map((r: { name: string }) => r.name),
  Object.keys(freeze.scenarios)
)
const rows: Record<string, unknown>[] = []
for (const run of log) {
  const { name } = run,
    dir = path.join(batch, name),
    site = path.join(dir, 'site')
  const get = (n: string) => json(path.join(dir, `${n}.json`))
  const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  const tasks = db.prepare('SELECT body FROM core_tasks').all()
  assert.equal(tasks.length, 1)
  const task = unpackTask(db, String(tasks[0].body)),
    s = task.orchestration
  const journal = db.prepare('SELECT count(*) AS n FROM core_writebacks').get()?.n
  const ledger = db.prepare('SELECT invocation_id,phase,input_tokens,output_tokens FROM core_ledger').all()
  db.close()
  assert.equal(ledger.length, s.invocations.length)
  const metrics = await get('metrics'),
    members: Record<string, { calls: number; tokens: number; missing: number }> = {}
  for (const [i, c] of s.invocations.entries()) {
    const rec = ledger.find((r) => r.invocation_id === c.id)
    assert(rec)
    assert.equal(rec.input_tokens, c.usage?.input ?? null)
    assert.equal(rec.output_tokens, c.usage?.output ?? null)
    members[c.agentId] ??= { calls: 0, tokens: 0, missing: 0 }
    const member = members[c.agentId]
    member.calls++
    if (c.usage) member.tokens += c.usage.input + c.usage.output
    else member.missing++
    const group = metrics.calls[i].group
    if (group) member.tokens += group.input + group.output
  }
  assert.equal(
    Object.values(members).reduce((n, m) => n + m.tokens, 0),
    metrics.totals.tokens
  )
  const delivered = s.status === 'completed' && run.check === 0 && run.code === 0
  const row = {
    name,
    task: task.id,
    status: s.status,
    reason: s.failureReason ?? s.blockedReason,
    calls: ledger.length,
    pendingInvoices: ledger.filter((l) => l.phase === 'pending_bill').length,
    repairs: s.repairs?.length ?? 0,
    planRepairs: s.invocations.filter((c: { kind: string }) => c.kind === 'plan_repair').length,
    tests: s.testResult?.tests,
    delivered,
    interrupted: run.interrupted,
    recovered: !!(
      run.interrupted &&
      s.status === 'completed' &&
      !journal &&
      s.decisions.some((d: { kind: string }) => d.kind === 'writebackRecovery')
    ),
    seconds: Math.round((Date.parse(run.end) - Date.parse(run.start)) / 1000),
    members,
    ...metrics.totals,
  }
  row.first =
    delivered &&
    !row.repairs &&
    !row.planRepairs &&
    !s.replans?.length &&
    s.invocations.every((c: { status: string }) => c.status === 'succeeded')
  rows.push(row)
  if (!delivered) continue
  assert.equal(journal, 0)
  assert.equal(planDigest(s, hash), s.planHash)
  verifyContributors(s, hash)
  const docs = integratedFiles(s, new Set(s.plan.nodes.map((n: { id: string }) => n.id)))
  assert.equal(hash(docs), s.subjectHash)
  assert.equal(hash(s.documents), s.subjectHash)
  const checkpoint = await get('recovery')
  assert.equal(checkpoint.id, task.id)
  assert.equal(checkpoint.subjectHash, s.subjectHash)
  const after = await get('after'),
    { original } = await get('baseline')
  const expected = { ...original }
  for (const [f, content] of Object.entries(docs)) {
    const src = path.join(site, f)
    if (content === null) {
      delete expected[f]
      await assert.rejects(lstat(src), { code: 'ENOENT' })
    } else expected[f] = sha(String(content))
  }
  assert.deepEqual(expected, after)
  for (const [f, digest] of Object.entries(expected))
    assert.equal(sha(await readFile(path.join(site, f))), digest)
  for (const n of s.plan.nodes) {
    const attempt = s.nodeStates[n.id].currentAttemptId
    const call = s.invocations.findLast(
      (c: { attemptId: string; native?: { checkpointId: string } }) =>
        c.attemptId === attempt && c.native?.checkpointId
    )
    const saved = path.join(dir, 'native/base', call.native.checkpointId)
    const manifest = await json(path.join(saved, 'manifest.json'))
    assert.equal(manifest.id, call.native.checkpointId)
    for (const f of n.writeScope) {
      const v = s.outputs[n.id].files[f]
      if (v === null) assert(!Object.hasOwn(manifest.files, f))
      else {
        assert.equal(manifest.files[f].sha256, sha(v))
        assert.equal(sha(await baselineBytes(path.dirname(saved), manifest, f)), sha(v))
      }
    }
  }
  const signal = AbortSignal.timeout(180000)
  let build: { status: string; detail?: string; modules?: number },
    result: { status: string; detail?: string; tests: number; screenshots?: unknown[] }
  if (s.project.python) ({ build, result } = await pythonCheck(s, signal, process.env.NEKO_TEST_PYTHON))
  else if (s.project.live) {
    const viewer = verificationBrowser(repo),
      options = { protectedPaths: [] }
    try {
      const tree = await projectTree(site, s.project.live, options)
      const state = { ...s, project: { ...s.project, tree }, localCheckAt: new Date().toISOString() }
      const checked = await runProject({
        root: site,
        options,
        state,
        signal,
        browser: viewer.browser,
        progress() {},
      })
      build = checked.projectRun
      result = checked.result
    } finally {
      await viewer.close()
    }
  } else {
    build = await integrationBuild(s, signal)
    ;({ result } = await testCandidate(s, signal))
  }
  assert.equal(build.status, 'passed', build.detail)
  assert.equal(result.status, 'passed', result.detail)
  assert.equal(result.tests, s.testResult.tests)
  row.verification = {
    tested: result.tests,
    modules: build.modules,
    views: result.screenshots?.length,
    subjectHash: s.subjectHash,
    originals: Object.keys(original).length,
    probes: await get('audit'),
  }
  console.log('PASS', name, row.calls, row.tokens, row.tests, row.recovered)
}
const total = (k: string) => rows.reduce((n, row) => n + Number(row[k] ?? 0), 0)
const summary = {
  sample: rows.length,
  delivered: total('delivered'),
  first: total('first'),
  interrupted: total('interrupted'),
  recovered: total('recovered'),
  calls: total('calls'),
  input: total('input'),
  output: total('output'),
  tokens: total('tokens'),
  cached: total('cached'),
  separateCacheReads: total('separateCacheReads'),
  pendingInvoices: total('pendingInvoices'),
  estimateMicros: total('estimateMicros'),
}
const version = (await json(path.join(app, installed ? 'package.json' : 'desktop/package.json'))).version
console.log(version, summary)
await writeFile(
  path.join(out, installed ? 'installed.json' : 'source.json'),
  JSON.stringify({ id, version, summary, rows }, null, 2)
)
