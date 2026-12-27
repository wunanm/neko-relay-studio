import type { Invocation, Ledger, BrowserCase } from './verification-evidence.mts'
import { evidence as readEvidence } from './verification-evidence.mts'
// Explicit live integration test. Only the disposable project receives a merge.
import { createOrchestrationApi } from '../src/orchestration/api.mts'
import { bailianResources } from '../src/orchestration/ledger.mts'
import { readFile, writeFile, mkdtemp, realpath, readdir } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { verificationBrowser } from './verification-browser.mts'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
if (process.argv[2] !== '--live') throw Error('Explicit --live required')

import { scan } from './cross-scan.mts'
import { projects, requirement } from './cross-projects.mts'
import assert from 'node:assert/strict'
import { cp, lstat } from 'node:fs/promises'
const name = process.argv[3]
assert(Object.hasOwn(projects, name))
const spec = projects[name],
  { files, references } = spec,
  command = requirement(spec)
const root = await realpath(path.resolve(import.meta.dirname, '../..'))
const source = path.join(root, 'frontend/node_modules', name)
assert.equal(JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8')).version, spec.version)
const dir = await mkdtemp(path.join(tmpdir(), 'neko-cross-'))
console.log(dir)
const site = path.join(dir, 'site')
async function fingerprint(folder: string) {
  const entries = []
  for (const f of (await readdir(folder, { recursive: true })).sort()) {
    const target = path.join(folder, f)
    const st = await lstat(target)
    assert(!st.isSymbolicLink())
    if (st.isFile())
      entries.push([
        f,
        createHash('sha256')
          .update(await readFile(target))
          .digest('hex'),
      ])
  }
  return Object.fromEntries(entries)
}
const original = await fingerprint(source)
await cp(source, site, { recursive: true })
assert.deepEqual(await fingerprint(site), original)
await writeFile(
  path.join(dir, 'baseline.json'),
  JSON.stringify({ name, version: spec.version, original }, null, 2)
)
const viewer = verificationBrowser(root),
  { browser } = viewer
const resources = await bailianResources(process.env)
if (!resources?.direct) throw Error('Bailian unavailable')
// Only the isolated published package, never a user-selected working tree.
const includeOutputs = [
  ...new Set<string>(
    references
      .flatMap((f) => f.split('/').slice(0, -1))
      .filter((part) => /^(dist|out|build|target)$/i.test(part))
  ),
]
const api = createOrchestrationApi({
  fileOptions: { includeOutputs },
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

try {
  await api.start()
  await req('/api/orchestration/registry')
  const { task } = await req(base, {
    title: `${name} v2.3.9`,
    command,
    workspacePath: site,
    mode: 'smart',
    idempotencyKey: randomUUID(),
    planning: { engineering: true, native: true, generateTests: true, files, references },
    team: {
      mode: 'fixed',
      size: 3,
      parallelism: 2,
      roles: { dsh: 'developer', [cat]: 'frontend', codex: 'integrator' },
      alternates: [],
    },
    selection: { candidates: ['dsh', cat, 'codex'], preferred: ['codex'] },
    automation: { maxReworks: 2, autoDeliver: false },
    budgets: {
      maxIntegrationTokens: 128000,
      maxCalls: 32,
      maxWallMs,
      maxCost: { currency: 'CNY', amount: 0.35 },
    },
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
        limits: { maxCalls: 12, maxWallMs },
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
      for (const [i, n] of s.plan.nodes.entries()) {
        assert.deepEqual(n.writeScope, [files[i]])
        assert.equal(s.assignments[n.id], ['dsh', cat, 'codex'][i])
      }
      assert(
        spec.browser
          ? cases.length === 4 &&
              cases.every((c: BrowserCase) => c.kind === 'browser' && c.file === files[1]) &&
              s.project.suite.companions
          : s.project.suite.complete &&
              cases.every((c: BrowserCase) => c.kind === 'call') &&
              files.every((f: string) => cases.filter((c: BrowserCase) => c.file === f).length >= 2)
      )
      assert.deepEqual(await fingerprint(site), original)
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
      assert(
        approved &&
          t.workspacePath === site &&
          s.testResult?.status === 'passed' &&
          s.buildResult?.status === 'passed'
      )
      if (spec.browser) {
        assert(s.testResult.screenshots.length === 8 && s.testResult.coveragePending?.length === 0)
        await scan({ browser, s, dir })
      }
      assert.deepEqual(await fingerprint(site), original)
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
    if (s.status === 'completed' && merged) break
    if (['blocked', 'failed', 'cancelled', 'needs_revision', 'paused'].includes(s.status)) {
      console.log(s.testResult?.detail?.slice(0, 350))
      process.exitCode = 1
      break
    }
    if (approved && s.status === 'awaiting_approval') throw Error('Reapproval required')
    if (i === 1299) throw Error('Timeout')
  }

  assert.deepEqual(await fingerprint(source), original)
  const snapshot = await fingerprint(site)
  for (const [f, h] of Object.entries(original)) assert.equal(snapshot[f], h)
  await writeFile(path.join(dir, 'after.json'), JSON.stringify(snapshot, null, 2))
} finally {
  try {
    api.close()
  } finally {
    await viewer.close()
  }
}
