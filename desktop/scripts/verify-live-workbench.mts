// Opt-in local release test. Operate only on a fresh package copy. No model doubles,
// response interception, operator prompts, injected task state or edited deliveries.
import { tcpPort } from '../../backend/src/tcpPort.mts'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'
import { scenarios, contract } from '../../backend/scripts/stability-projects.mts'
import { observeOutages } from './observe-outages.mts'
import { directoryCase, auditMigration } from '../../backend/scripts/stability-directory.mts'
import { bailianResources } from '../../backend/src/orchestration/ledger.mts'
import { createRelayServer } from '../../backend/src/server.mts'
import { chromium } from 'playwright-core'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdtemp, cp, readdir } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
const continuity = process.argv.includes('--continuity')
const spec: typeof scenarios.typescript & Partial<Omit<typeof directoryCase, 'references'>> = continuity
  ? scenarios.typescript
  : directoryCase
let outage: Awaited<ReturnType<typeof observeOutages>> | undefined
const root = path.resolve(import.meta.dirname, '../..'),
  source = path.join(root, spec.source)
assert.equal(process.argv[2], '--measured')
const dir = await mkdtemp(path.join(verificationRoot, continuity ? 'continuity-' : 'observe-')),
  site = path.join(dir, 'site')
console.log(dir)
const title = continuity ? 'Zod · 联系人导入检查' : 'Picomatch · 模块迁移',
  agents = ['dsh', 'neko:gemini-4-neon-medium', 'codex']
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
async function fingerprint(folder: string) {
  const out: Record<string, string> = {}
  for (const f of (await readdir(folder, { withFileTypes: true, recursive: true })).sort((a, b) =>
    a.name.localeCompare(b.name)
  )) {
    assert(!f.isSymbolicLink())
    if (!f.isFile()) continue
    const file = path.join(f.parentPath, f.name)
    out[path.relative(folder, file).replaceAll('\\', '/')] = sha(await readFile(file))
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)))
}
const json = (name: string, data: unknown) =>
  writeFile(path.join(dir, `${name}.json`), JSON.stringify(data, null, 2))
const upstream = await fingerprint(source)
assert.equal(JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8')).version, spec.version)
await cp(source, site, { recursive: true })
assert.deepEqual(await fingerprint(site), upstream)
if (spec.test) {
  assert(typeof spec.tests === 'string')
  await writeFile(path.join(site, spec.test), spec.tests, { flag: 'wx' })
}
const original = await fingerprint(site)
async function freeze() {
  const files: Record<string, string> = {}
  for (const part of ['frontend/dist', 'backend/src', 'backend/scripts']) {
    const list = await fingerprint(path.join(root, part))
    for (const [file, h] of Object.entries(list))
      if ((part === 'frontend/dist' || file.endsWith('.mts')) && !file.endsWith('.test.mts'))
        files[`${part}/${file}`] = h
  }
  files.link = sha(await readFile(path.join(root, 'desktop/scripts/observe-outages.mts')))
  files.runner = sha(await readFile(import.meta.filename))
  return sha(JSON.stringify(files))
}
const version = await freeze()
await json('baseline', { upstream, original, version })
const resources = await bailianResources(process.env)
assert(resources?.direct, 'real provider unavailable')
const maxWallMs = 1200000
const env = { NEKO_CODEX_ENABLED: '1', NEKO_AGY_ENABLED: '1' }
const server = await createRelayServer({
  port: 0,
  seedDemo: false,
  projectRoot: root,
  dataFile: path.join(dir, 'tasks.json'),
  orchestration: { resources },
  env,
})
const url = `http://127.0.0.1:${tcpPort(server)}`
const base = '/api/orchestration/tasks'
async function req(suffix: string, body?: object) {
  const response = await fetch(
    url + suffix,
    body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}
  )
  const data = await response.json()
  if (!response.ok) throw Error(`HTTP ${response.status} ${data.code} ${String(data.error).slice(0, 140)}`)
  return data
}
type Receipt = {
  id: string
  task: string
  seq: number
  node: string
  agent: string
  workspace: string
  channel: string
  received: number
  at: string
}
type WorkState = import('./observe-outages.mts').ObservedState & {
  documents: Record<string, string | null>
  planVersion: number
  testResult: { tests: number }
  repairs?: unknown[]
}
let browser: import('playwright-core').Browser | undefined,
  route = ''
const errors: Array<string> = [],
  actions: Array<string> = [],
  started = Date.now(),
  frames: Awaited<ReturnType<typeof captureFrame>>[] = [],
  events: Receipt[] = [],
  captures = new Set()
const button = (page: import('playwright-core').Page, name: string) =>
  page.getByRole('button', { name, exact: true }).first()
const tab = (page: import('playwright-core').Page, text: string | RegExp) =>
  page.locator('.n-workbench .n-desk-tools button').filter({ hasText: text }).first().click()
const shot = async (page: import('playwright-core').Page, name: string) => {
  if (captures.has(name)) return
  await page.screenshot({ path: path.join(dir, `${name}.png`), timeout: 12000 })
  captures.add(name)
}
async function pageFor(mode: string, origin = url) {
  assert(browser)
  const page = await browser.newPage({ viewport: { width: 1500, height: 940 }, locale: 'zh-CN' })
  page.setDefaultTimeout(24000)
  page.on('pageerror', (err) => errors.push(err.name))
  // Listen to actual UI events, retaining only receipt keys and timings.
  if (mode === 'watch') {
    await page.exposeFunction('receiptObserved', (r: Receipt) => events.push(r))
    await page.addInitScript(() => {
      window.addEventListener('neko:terminal', (event) => {
        if (!(event instanceof CustomEvent)) return
        const p = event.detail
        Reflect.get(
          window,
          'receiptObserved'
        )({
          agent: p.agentId,
          node: p.nodeId,
          task: p.taskId,
          id: p.invocationId,
          workspace: p.workspaceId,
          seq: p.row.seq,
          at: p.row.at,
          received: Date.now(),
          channel: p.row.channel,
        })
      })
    })
  }
  await page.goto(origin, { waitUntil: 'domcontentloaded' })
  await button(page, '稍后设置')
    .click({ timeout: 3000 })
    .catch(() => {})
  const board = page.locator('.lb')
  await button(page, '全部项目').click()
  await page.locator('.n-project-index .orca-task-row').filter({ hasText: title }).click()
  await page.getByRole('separator', { name: '调整工作区宽度' }).press('End')
  await board.waitFor()
  if (mode === 'watch') {
    await tab(page, '终端')
    await page.locator('.watch').waitFor()
  }
  return page
}
type WorkbenchPage = Awaited<ReturnType<typeof pageFor>>
let canvas: WorkbenchPage, watch: WorkbenchPage, diff: WorkbenchPage
async function captureFrame(s: WorkState) {
  const [graph, streams, compare] = await Promise.all([
    canvas.evaluate(() => ({
      nodes: [...document.querySelectorAll('.lb-node')].map((n) => [
        n.getAttribute('data-tone'),
        n.querySelector('em')?.textContent,
      ]),
      members: [...document.querySelectorAll('.lb-team button')].map((n) => [
        n.querySelector('b')?.textContent,
        n.getAttribute('data-tone'),
      ]),
      selected: document.querySelector('.lb-brief strong')?.textContent,
    })),
    watch.evaluate(() =>
      [...document.querySelectorAll('.wc')].map((c) => ({
        agent: c.getAttribute('data-member'),
        status: c.getAttribute('data-tone'),
        workspace: c.getAttribute('data-workspace'),
        rows: [...c.querySelectorAll('[data-seq]')].map((r) => [
          r.getAttribute('data-call'),
          Number(r.getAttribute('data-seq')),
          r.getAttribute('data-channel'),
        ]),
      }))
    ),
    diff.evaluate(() => ({
      attempt: document.querySelector('.ct-history')?.getAttribute('data-attempt'),
      member: document.querySelector('.ct-history')?.getAttribute('data-author'),
      path: document.querySelector('.pd-nav strong')?.textContent,
      pairs: document.querySelectorAll('.pd-pair').length,
      follow: document.querySelector('.ct-history button')?.getAttribute('aria-pressed'),
    })),
  ])
  const t = Date.now(),
    frame = {
      t,
      status: s.status,
      running: s.invocations.filter((c) => c.status === 'running').map((c) => c.id),
      graph,
      streams,
      compare,
    }
  return frame
}
async function inspect(s: WorkState) {
  const frame = await captureFrame(s)
  const { graph, streams, compare } = frame
  const prev = frames.at(-1)
  if (!prev || JSON.stringify({ ...frame, t: 0 }) !== JSON.stringify({ ...prev, t: 0 })) {
    frames.push(frame)
    await json('views', { errors, actions, events, frames })
  }
  const shots = []
  if (s.status === 'running') {
    const live = graph.members.filter((m) => m[1] === 'live').length
    if (live) shots.push(shot(canvas, live > 1 ? 'parallel' : 'active'))
    if (streams.some((c) => c.status === 'live' && c.rows.length)) shots.push(shot(watch, 'receiving'))
    for (const c of streams)
      if (c.rows.length && c.status === 'live')
        shots.push(shot(watch, `live-${agents.indexOf(c.agent ?? '')}`))
    if (compare.attempt && compare.pairs) {
      shots.push(shot(diff, 'review-during-run'))
      if (compare.member !== prev?.compare.member)
        await shot(diff, `follow-${agents.indexOf(compare.member ?? '')}`)
    }
  }
  await Promise.all(shots)
  return frame
}
let granted = false,
  approved = false,
  merged = false,
  task: Awaited<ReturnType<typeof req>>['task'],
  last = ''
try {
  const executablePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].find(existsSync)
  browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  })
  await req('/api/orchestration/registry')
  task = (
    await req(base, {
      title,
      command: continuity ? contract(spec) : spec.brief,
      workspacePath: site,
      mode: 'smart',
      idempotencyKey: randomUUID(),
      planning: continuity
        ? {
            engineering: true,
            native: true,
            generateTests: true,
            files: spec.files,
            references: spec.references,
            minFunctionCases: 2,
          }
        : {
            engineering: true,
            native: true,
            files: spec.files.filter((f) => !f.includes('/')),
            directoryOps: spec.directoryOps,
            references: [],
            test: spec.test,
          },
      team: {
        mode: 'fixed',
        size: 3,
        parallelism: 2,
        roles: { dsh: 'developer', [agents[1]]: 'frontend', codex: 'integrator' },
        alternates: [],
      },
      selection: { candidates: agents, preferred: ['codex'] },
      automation: { maxReworks: 2, autoDeliver: false },
      budgets: {
        maxIntegrationTokens: 180000,
        maxCalls: 40,
        maxWallMs,
        maxCost: { currency: 'CNY', amount: 0.5 },
      },
      unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] },
    })
  ).task
  route = `${base}/${task.id}`
  console.log('measured', task.id)
  ;[canvas, watch, diff] = await Promise.all(['graph', 'watch', 'diff'].map((mode) => pageFor(mode)))
  while (Date.now() - started < maxWallMs + 60000) {
    task = (await req(route)).task
    const s = task.orchestration
    const stage = [
      s.status,
      s.blockedReason,
      s.failureReason,
      s.invocations.length,
      s.attempts.length,
      events.length,
    ].join(' ')
    if (stage !== last) {
      console.log(stage)
      last = stage
    }
    const body = { expectedUpdatedAt: task.updatedAt, idempotencyKey: randomUUID() }
    assert.equal(task.workspacePath, site)
    if (s.status === 'awaiting_approval' && !granted) {
      await req(`${route}/grants`, {
        ...body,
        reason: '一次性原生工作台验收',
        kind: 'unknown_quota',
        providerId: 'bailian',
        connection: resources.accounts[0],
        resourceKeys: [resources.direct.modelId],
        limits: { maxCalls: 22, maxWallMs },
        expiresAt: new Date(Date.now() + maxWallMs).toISOString(),
      })
      granted = true
      continue
    }
    if (s.status === 'awaiting_approval' && !approved) {
      assert(s.planning.native && (continuity || s.project.test === spec.test))
      assert.deepEqual(s.project.files.slice().sort(), spec.files.slice().sort())
      assert.deepEqual(s.project.references, spec.references ?? [])
      if (continuity) {
        const cases: { kind: string; file: string }[] = s.project.suite.cases
        assert(
          s.project.suite.complete &&
            cases.every((c) => c.kind === 'call') &&
            spec.files.every((f) => cases.filter((c) => c.file === f).length >= 2)
        )
      } else {
        assert.deepEqual(
          s.project.directoryOps.map(({ from, to }: { from: string; to: string }) => ({ from, to })),
          spec.directoryOps
        )
        assert(
          s.project.fileOps.every(
            (o: { kind: string; owner: string }) => o.kind === 'rename' && o.owner === 'work1'
          )
        )
      }
      assert.equal(s.plan.nodes.length, 3)
      for (const [i, n] of s.plan.nodes.entries()) {
        assert.deepEqual(
          n.writeScope.slice().sort(),
          continuity ? [spec.files[i]] : directoryCase.scopes[i].slice().sort()
        )
        assert.equal(s.assignments[n.id], agents[i])
      }
      await canvas.locator('.lb-node').nth(3).waitFor()
      await shot(canvas, 'plan')
      await tab(diff, 'Diff')
      await button(diff, '跟随最新提交').click()
      actions.push('follow')
      if (continuity) outage = await observeOutages({ url, pageFor, tab, button, shot, json })
      assert.deepEqual(await fingerprint(site), original)
      await server.desktopProject({
        id: task.id,
        action: 'approval',
        body: {
          ...body,
          ...(!continuity && { confirmFileOps: true }),
          gate: 'plan',
          decision: 'approve',
          planHash: s.planHash,
          planVersion: s.planVersion,
        },
      })
      approved = true
      continue
    }
    if (approved) {
      outage?.observe(s)
      await inspect(s)
    }
    if (s.status === 'awaiting_merge_approval' && !merged) {
      assert(
        approved &&
          s.testResult.status === 'passed' &&
          s.testResult.tests === (continuity ? s.project.suite.cases.length : 5) &&
          s.buildResult.status === 'passed'
      )
      assert.equal(s.plan.nodes.length, 3)
      await watch.locator('.wc').nth(2).waitFor()
      await diff.locator('.pd-pair').first().waitFor()
      await wait(400)
      await inspect(s)
      await shot(watch, 'channels')
      await shot(diff, 'followed')
      // Follow the actual member checkpoint into the review panel, then back.
      const owner = agents[1],
        node = s.plan.nodes[1]
      await canvas.locator('.lb-node').filter({ hasText: '步骤 02' }).click()
      await button(canvas, '观测终端').click()
      const channel = canvas.locator(`.wc[data-member="${owner}"]`)
      await channel.waitFor()
      assert.equal(await channel.locator('select').inputValue(), `n:${node.id}`)
      await channel.locator('.wc-filter button').click()
      await channel.locator('[data-seq]').first().waitFor()
      await shot(canvas, 'filtered')
      await channel.locator('footer button').filter({ hasText: 'Diff' }).click()
      await canvas.locator('.pd-pair').first().waitFor()
      const history = canvas.locator('.ct-history')
      assert.equal(await history.getAttribute('data-author'), owner)
      assert.equal(await canvas.locator('.pd-nav strong').textContent(), node.writeScope[0])
      assert(
        s.attempts.some(
          (a: WorkState['attempts'][number]) => a.agentId === owner && a.files && a.nodeId === node.id
        )
      )
      await shot(canvas, 'linked-diff')
      actions.push('node-to-member-to-diff')
      await tab(canvas, '进度')
      await button(diff, '任务基线对比').click()
      await diff.locator('.pd-pair').first().waitFor()
      await shot(diff, 'candidate')
      assert.deepEqual(await fingerprint(site), original)
      await server.desktopProject({
        id: task.id,
        action: 'approval',
        body: {
          ...body,
          ...(!continuity && { confirmFileOps: true }),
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
    if (['blocked', 'failed', 'cancelled', 'needs_revision', 'paused'].includes(s.status))
      throw Error([s.status, s.blockedReason, s.failureReason].join('/'))
    await wait(350)
  }
  assert(merged && task.orchestration.status === 'completed')
  const s: WorkState = task.orchestration
  await canvas.locator('.lb-node[data-tone=done]').nth(4).waitFor()
  await shot(canvas, 'complete')
  const end = await inspect(s)
  // Start a clean client, no renderer history. Its terminal must reconstruct from the stored receipts.
  const rejoined = await pageFor('watch')
  await rejoined.locator('.wc[data-member="codex"] [data-seq]').first().waitFor()
  for (const agent of agents) {
    const lane = rejoined.locator(`.wc[data-member="${agent}"]`)
    await lane.locator('.wc-filter button').click()
    assert.equal(
      await lane.locator('[data-seq]').count(),
      s.invocations.filter((c) => c.agentId === agent).reduce((n, c) => n + (c.terminal?.length ?? 0), 0)
    )
  }
  await shot(rejoined, 'reconnected')
  await rejoined.close()
  actions.push('new-client-tail')
  const observed = new Set(events.map((r) => r.agent))
  const receipts = s.invocations.filter((c) => c.kind === 'execution')
  assert.deepEqual(new Set(receipts.map((c) => c.agentId)), new Set(agents))
  assert(receipts.every((c) => c.origin === 'measured'))
  const after = await fingerprint(site)
  const allow = new Set(spec.files)
  for (const f of new Set([...Object.keys(original), ...Object.keys(after)]))
    if (!allow.has(f)) assert.equal(after[f], original[f], f)
  for (const [f, text] of Object.entries(s.documents))
    assert.equal(after[f], text === null ? undefined : sha(text), f)
  assert.deepEqual(await fingerprint(source), upstream)
  assert(!continuity || outage)
  const audit = outage ? await outage.finish(s) : await auditMigration(source, site, dir)
  if (continuity)
    execFileSync(
      process.execPath,
      [path.join(root, 'backend/scripts/stability-check.mts'), dir, 'typescript'],
      { windowsHide: true, stdio: 'inherit' }
    )
  assert.equal(await freeze(), version)
  const seen = new Map()
  for (const r of events) {
    const c = receipts.find((c) => c.id === r.id)
    assert(
      c && c.agentId === r.agent && c.nodeId === r.node && c.native.id === r.workspace && r.task === task.id
    )
    assert.equal(r.seq, (seen.get(r.id) ?? 0) + 1)
    seen.set(r.id, r.seq)
    assert(c.terminal.some((t) => t.seq === r.seq && t.channel === r.channel && t.at === r.at))
  }
  const stats = agents.map((agent) => {
    const calls = receipts.filter((c) => c.agentId === agent)
    const observed = events.filter((e) => e.agent === agent)
    const snapshots = frames.filter((f) => f.streams.some((c) => c.agent === agent && c.status === 'live'))
    const domKeys = new Set(
      frames.flatMap((f) =>
        f.streams.filter((c) => c.agent === agent).flatMap((c) => c.rows.map(([id, n]) => `${id}/${n}`))
      )
    )
    return {
      agent,
      calls: calls.length,
      output: calls.reduce((a, c) => a + (c.terminal?.length || 0), 0),
      sse: observed.length,
      rendered: observed.filter((e) => domKeys.has(`${e.id}/${e.seq}`)).length,
      liveFrames: snapshots.length,
      duringCall: observed.filter(
        (e) => e.received <= Date.parse(calls.find((c) => c.id === e.id)?.endedAt ?? '')
      ).length,
      kinds: [...new Set(observed.map((e) => e.channel))],
    }
  })
  const expectedOrder = s.attempts
    .filter((a) => a.files && a.planVersion === s.planVersion)
    .sort((a, b) => a.endedAt.localeCompare(b.endedAt))
    .map((a) => a.id)
  const shown = [
    ...new Set(
      frames
        .filter((f) => f.compare.attempt && f.compare.pairs && f.compare.follow === 'true')
        .map((f) => f.compare.attempt)
    ),
  ]
  const expectedOwners = expectedOrder.map((id) => s.attempts.find((a) => a.id === id)?.agentId)
  const orderMatches = JSON.stringify(shown) === JSON.stringify(expectedOrder)
  const proof = {
    expectedOwners,
    orderMatches,
    version,
    id: task.id,
    wallMs: Date.now() - started,
    stats,
    audit,
    tests: s.testResult.tests,
    faults: errors,
    repairs: s.repairs?.length ?? 0,
    transitions: [...new Set(frames.map((f) => f.status))],
    peak: Math.max(...frames.map((f) => f.graph.members.filter((m) => m[1] === 'live').length)),
    comparisons: [
      ...new Set(frames.filter((f) => f.compare.attempt && f.compare.pairs).map((f) => f.compare.member)),
    ],
    diffWhileRunning: frames.some((f) => f.status === 'running' && f.compare.attempt && f.compare.pairs),
    clicks: actions,
    channels: end.streams.length,
    shots: [...captures],
  }
  await json('proof', proof)
  console.log(JSON.stringify(proof))
  assert.equal(observed.size, 3)
  assert.deepEqual(errors, [])
  assert(stats.every((s) => s.output > 0 && s.sse === s.output && s.rendered === s.output))
  assert(proof.peak >= 2 && proof.diffWhileRunning)
  assert(orderMatches, 'Followed checkpoints differ from completion order')
  console.log('PASS measured joint workbench and independent audit')
} finally {
  await json('views', { errors, actions, events, frames })
  outage?.close()
  if (browser) await browser.close()
  await server.shutdown()
  if (route)
    execFileSync(process.execPath, [path.join(root, 'backend/scripts/cloudwave-report.mts'), dir], {
      windowsHide: true,
      stdio: 'inherit',
    })
}
