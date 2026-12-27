import type { Invocation, Ledger, BrowserCase } from './verification-evidence.mts'
import { evidence as readEvidence } from './verification-evidence.mts'
// Explicit live integration test. Only the disposable project receives a merge.
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { bailianResources } from '../src/orchestration/ledger.mts'
import { readFile, writeFile, mkdir, copyFile, mkdtemp, realpath, readdir } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { verificationBrowser } from './verification-browser.mts'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
if (process.argv[2] !== '--live') throw Error('Explicit --live required')
const source = process.argv[3],
  root = await realpath(path.resolve(import.meta.dirname, '../..'))
const { command } = JSON.parse(await readFile(path.join(source, 'task.json'), 'utf8'))
const resume = process.argv[4]
if (resume && !/^neko-auto-[a-zA-Z0-9]{6}$/.test(resume)) throw Error('Invalid run')
const old = resume && process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Temp', resume)
const dir = resume
  ? existsSync(path.join(tmpdir(), resume)) || !old
    ? path.join(tmpdir(), resume)
    : old
  : await mkdtemp(path.join(tmpdir(), 'neko-auto-'))
console.log(dir)
const site = path.join(dir, 'site')
if (!resume) {
  await mkdir(site)
  for (const name of ['index.html', 'styles.css', 'music.js', 'art.js'])
    await copyFile(path.join(source, 'original', name), path.join(site, name))
}
const fingerprint = async (folder: string) =>
  Object.fromEntries(
    await Promise.all(
      (await readdir(folder)).sort().map(async (f) => [
        f,
        createHash('sha256')
          .update(await readFile(path.join(folder, f)))
          .digest('hex'),
      ])
    )
  )
if (!resume) {
  const original = await fingerprint(path.join(source, 'original'))
  if (JSON.stringify(original) !== JSON.stringify(await fingerprint(site))) throw Error('B0 mismatch')
  await writeFile(path.join(dir, 'baseline.json'), JSON.stringify(original, null, 2))
}
const viewer = verificationBrowser(root),
  { browser } = viewer
const resources = await bailianResources(process.env)
if (!resources?.direct) throw Error('Bailian unavailable')
const api = createOrchestrationApi({
  dataFile: path.join(dir, 'tasks.json'),
  broadcast() {},
  browser,
  resources,
  env: { NEKO_CODEX_ENABLED: '1', NEKO_AGY_ENABLED: '1' },
})
const base = '/api/orchestration/tasks'
async function req(url: string, body?: Record<string, unknown>) {
  const r = await api.handle(body ? 'POST' : 'GET', url, body)
  if (r.status >= 400) throw Error(`${r.body.code} ${r.body.error}`)
  return readEvidence(r.body)
}
const cat = 'neko:gemini-4-neon-medium',
  maxWallMs = 1200000
const files = ['shelf.js', 'index.html', 'app.js']
try {
  const probe = await browser({
    inputs: { 'index.html': '<html><body><h1>Ready</h1></body></html>' },
    item: { file: 'index.html', input: [], expected: [['visible', 'h1']] },
    viewport: { width: 1280, height: 900 },
    signal: AbortSignal.timeout(40000),
  })
  if (!probe.jpeg) throw Error(`Browser preflight failed ${probe.issues}`)
  await api.start()
  await req('/api/orchestration/registry')
  const { task } = resume
    ? { task: (await req(base)).tasks[0] }
    : await req(base, {
        title: '云汐音乐 v2.3.8 自动验收',
        command,
        workspacePath: site,
        mode: 'smart',
        idempotencyKey: randomUUID(),
        context: { images: [(await readFile(path.join(source, 'target.jpg'))).toString('base64')] },
        planning: {
          engineering: true,
          native: true,
          generateTests: true,
          visual: true,
          files,
          references: ['styles.css', 'art.js', 'music.js'],
        },
        team: {
          mode: 'fixed',
          size: 3,
          parallelism: 2,
          roles: { dsh: 'developer', [cat]: 'frontend', codex: 'integrator' },
          alternates: [],
        },
        selection: { candidates: ['dsh', cat, 'codex'], preferred: ['codex'] },
        automation: { maxReworks: 2, visualReserve: 2, autoDeliver: false },
        budgets: {
          maxIntegrationTokens: 128000,
          maxCalls: 32,
          maxWallMs,
          maxCost: { currency: 'CNY', amount: 0.35 },
        },
        unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] },
      })
  const route = `${base}/${task.id}`
  const prior = (await req(route)).task
  if (prior.workspacePath !== site || prior.command !== command) throw Error('Wrong task')
  let last = '',
    granted = !!prior.orchestration.grants.length,
    approved = !!prior.orchestration.project?.nativeBase,
    merged = false
  if (prior.orchestration.blockedReason === 'ENGINE_ERROR' && approved) {
    await api.desktopProject({
      id: task.id,
      action: 'test',
      body: {
        idempotencyKey: randomUUID(),
        expectedUpdatedAt: prior.updatedAt,
        subjectHash: prior.orchestration.subjectHash,
      },
    })
  }
  if (process.argv[5] === '--confirmed-cat-stopped') {
    const pending = prior.orchestration.invocations.filter((c: Invocation) => c.status === 'unknown')
    if (pending.length !== 1 || pending[0].agentId !== cat || !pending[0].native?.threadId)
      throw Error('Not the interrupted cat')
    await req(`${route}/recover`, {
      idempotencyKey: randomUUID(),
      expectedUpdatedAt: prior.updatedAt,
      decision: 'retry',
      confirmedStopped: true,
      invocationIds: [pending[0].id],
    })
  }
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
        reason: '云汐音乐真实工具验收',
        kind: 'unknown_quota',
        providerId: 'bailian',
        connection: resources.accounts[0],
        resourceKeys: [resources.direct.modelId],
        limits: { maxCalls: 12, maxWallMs },
        expiresAt: new Date(Date.now() + maxWallMs).toISOString(),
      })
      granted = true
      continue
    }
    if (s.status === 'awaiting_approval' && !approved) {
      if (
        !s.planning.visual ||
        !s.planning.native ||
        s.project.files.length !== 3 ||
        !files.every((f) => s.project.files.includes(f)) ||
        s.project.suite.cases.length !== 4 ||
        !s.project.suite.cases.every((c: BrowserCase) => c.kind === 'browser' && c.file === 'index.html')
      )
        throw Error('Unexpected proposal')
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: {
          ...body,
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
      if (
        !approved ||
        s.testResult?.status !== 'passed' ||
        s.testResult.visual?.status !== 'passed' ||
        s.testResult.screenshots?.length !== 8 ||
        t.workspacePath !== site
      )
        throw Error('Unexpected delivery')
      await api.desktopProject({
        id: t.id,
        action: 'approval',
        body: {
          ...body,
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
    if (s.status === 'completed' && (merged || resume)) break
    if (['blocked', 'failed', 'cancelled', 'needs_revision', 'paused'].includes(s.status)) {
      console.log(s.testResult?.detail?.slice(0, 350))
      process.exitCode = 1
      break
    }
    if (i === 1299) throw Error('Timeout')
  }
} finally {
  try {
    api.close()
  } finally {
    await viewer.close()
  }
}
