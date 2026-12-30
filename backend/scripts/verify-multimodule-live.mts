import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { cp, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { baselineBytes } from '../src/orchestration/workspace/baseline.mts'
import type {
  Integration,
  Invocation,
  Lease,
  PlanNode,
  Repair,
  Reservation,
} from './verification-evidence.mts'
import { unpackTask } from './verification-evidence.mts'
// Fresh isolated copies only. --double additionally faults the dedicated
// executor bound to the active call of this test host.
import { verificationRoot } from './verification-temp.mts'

const root = path.resolve(import.meta.dirname, '../..'),
  live = process.argv[2] === '--live'
const audit = process.argv[2] === '--audit'
assert(live || audit || (process.argv[2] === '--host' && process.send))
const observed = process.argv.includes('--observe-restart')
const triple = process.argv.includes('--triple')
const track = process.argv.find((s) => s.startsWith('--track='))
const double = process.argv.includes('--double'),
  generating = double || process.argv.includes('--generating')
const lifecycle = /verify-lifecycle-live\.m(?:ts|js)$/.test(process.argv[1]),
  prefix = generating ? 'flight-' : lifecycle ? 'life-' : observed ? 'history-' : 'multi-'
const dir = live ? await mkdtemp(path.join(verificationRoot, prefix)) : path.resolve(process.argv[3])
assert.equal(path.dirname(dir), verificationRoot)
assert(path.basename(dir).startsWith(prefix) && /^[\w-]+$/.test(path.basename(dir)))
const site = path.join(dir, 'site'),
  app = live
    ? path.resolve(generating || process.argv[3] === '--observe-restart' ? root : (process.argv[3] ?? root))
    : audit
      ? path.resolve(process.argv[4] ?? root)
      : process.argv[5]
const spec = await import(
  generating && !(double && lifecycle)
    ? './flight-case.mts'
    : lifecycle
      ? './lifecycle-case.mts'
      : './multimodule-case.mts'
)
const { files, scopes, command, test, tests, src, version, shared, required, fileOps, dependencies } = track
  ? (await import('./sprint-cases.mts')).scenario(spec, track.slice(8), lifecycle)
  : spec
const expected = generating && !(double && lifecycle) ? 14 : 8
const count = expected + (track ? 2 : 0)
const ids = ['dsh', 'neko:gemini-4-neon-medium', 'codex'],
  hash = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex')
const json = async (name: string) => JSON.parse(await readFile(path.join(dir, `${name}.json`), 'utf8'))
const save = (name: string, value: unknown) =>
  writeFile(path.join(dir, `${name}.json`), JSON.stringify(value, null, 2))
async function snapshot() {
  const out: Record<string, string> = {}
  for (const f of await readdir(site, { recursive: true, withFileTypes: true })) {
    if (f.isDirectory()) continue
    assert(f.isFile())
    const p = path.join(f.parentPath, f.name)
    out[path.relative(site, p).split(path.sep).join('/')] = hash(await readFile(p))
  }
  return out
}
function state() {
  const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  try {
    const tasks = db.prepare('SELECT body FROM core_tasks').all()
    assert.equal(tasks.length, 1)
    return unpackTask(db, tasks[0].body).orchestration
  } finally {
    db.close()
  }
}
async function fingerprint() {
  const source = path.join(app, 'backend/src'),
    out: Record<string, string> = {}
  for (const f of (await readdir(source, { recursive: true })).sort()) {
    if (!/\.mjs$/.test(f) || /(?:[Tt]est|fixture)\.mjs$/.test(f)) continue
    out[f] = hash(await readFile(path.join(source, f)))
  }
  if (observed) {
    for (const f of (
      await readdir(path.join(app, 'frontend/dist'), { recursive: true, withFileTypes: true })
    ).filter((f) => f.isFile())) {
      const p = path.join(f.parentPath, f.name)
      out[path.relative(app, p)] = hash(await readFile(p))
    }
  }
  return hash(JSON.stringify(out))
}
if (live) {
  console.log(dir)
  const original = path.join(root, src)
  assert.equal(JSON.parse(await readFile(path.join(original, 'package.json'), 'utf8')).version, version)
  await cp(original, site, { recursive: true })
  await writeFile(path.join(site, test), tests, { flag: 'wx' })
  const before = await snapshot(),
    runtime = await fingerprint()
  assert(Object.keys(before).length > 500)
  await save('baseline', { runtime, before, command, files, scopes, test })
  if (generating) {
    try {
      await (await import('./flight-audit.mts')).drive({
        dir,
        app,
        before,
        snapshot,
        runtime,
        fingerprint,
        ids,
        files,
        double,
        lifecycle,
        triple,
        track,
        count,
      })
    } finally {
      if ((await readdir(dir)).includes('task.json'))
        execFileSync(process.execPath, [path.join(import.meta.dirname, 'cloudwave-report.mts'), dir], {
          stdio: 'inherit',
          windowsHide: true,
        })
    }
  } else {
    const ui = observed ? await (await import('./observe-restart.mts')).observer(dir) : null
    try {
      for (let phase = 0; phase < 3; phase++) {
        assert.equal(await fingerprint(), runtime)
        assert.deepEqual(await snapshot(), before)
        const child = fork(
          process.argv[1],
          ['--host', dir, String(phase), app, ...(observed ? ['--observe-restart'] : [])],
          { windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }
        )
        let killed = false
        child.on('message', (m) => {
          if (!m || typeof m !== 'object') return
          if ('kind' in m && m.kind && ui) {
            void ui
              .handle(m)
              .catch((e) => ui.fail(e))
              .finally(() => {
                if (child.connected) child.send('ack')
              })
          }
          if ('stop' in m && m.stop === phase && phase < 2 && !killed) killed = child.kill('SIGKILL')
        })
        const [code, signal] = await once(child, 'exit')
        console.log({ phase, pid: child.pid, code, signal, killed })
        if (phase === 2) {
          assert.equal(code, 0)
          break
        }
        assert(killed && (signal === 'SIGKILL' || code !== 0), 'host did not reach checkpoint')
        const point = await json(`stop${phase}`)
        assert.equal(point.pid, child.pid)
        const s = state()
        assert.equal(s.status, 'running')
        assert(s.localReceipts[point.call])
        assert.equal(s.invocations.length, point.count)
        await save(`exit${phase}`, { pid: child.pid, code, signal, killed })
        if (ui) await ui.stopped(phase).catch((e) => ui.fail(e))
      }
      await verifyRun({ runtime, before })
      if (ui) await ui.verify()
    } finally {
      if (ui) await ui.close()
      if ((await readdir(dir)).includes('task.json'))
        execFileSync(process.execPath, [path.join(import.meta.dirname, 'cloudwave-report.mts'), dir], {
          stdio: 'inherit',
          windowsHide: true,
        })
    }
  }
} else if (audit) {
  const initial = await json('baseline')
  assert.equal(initial.command, command)
  assert.deepEqual(initial.files, files)
  assert.equal(hash(tests), initial.before[test])
  await verifyRun(initial)
} else await host(Number(process.argv[4]))

async function verifyRun({ runtime, before }: { runtime: string; before: Record<string, string> }) {
  assert.equal(await fingerprint(), runtime)
  const s = state(),
    final = await snapshot()
  assert.equal(s.status, 'completed')
  const want = { ...before }
  for (const f of files) {
    if (s.documents[f] === null) delete want[f]
    else want[f] = hash(s.documents[f])
  }
  assert.deepEqual(final, want)
  const stops = await Promise.all([json('stop0'), json('stop1')])
  assert.equal(
    s.decisions.filter((d: { kind: string; cause: string }) => d.kind === 'recovery' && d.cause === 'restart')
      .length,
    2
  )
  const reports = await Promise.all([json('report0'), json('report1'), json('report2')])
  assert.equal(new Set(reports.map((r) => r.id)).size, 1)
  assert.equal(new Set(reports.map((r) => r.pid)).size, 3)
  for (const [i, p] of stops.entries()) {
    const exit = await json(`exit${i}`)
    assert.equal(exit.pid, p.pid)
    assert.equal(exit.pid, reports[i].pid)
    assert(exit.killed && (exit.signal === 'SIGKILL' || exit.code !== 0))
    const c = s.invocations.find((c: Invocation) => c.id === p.call)
    assert.equal(c.status, 'succeeded')
    assert.deepEqual(c.usage, p.usage)
    assert.equal(
      s.decisions.filter(
        (d: { kind: string; invocationId: string }) =>
          d.invocationId === c.id && ['localValidation', 'toolContinuation'].includes(d.kind)
      ).length,
      1
    )
    assert.deepEqual(
      s.invocations.slice(0, p.count).map((c: Invocation) => c.id),
      p.calls
    )
    assert.equal(c.native.checkpointId, p.checkpointId)
    const subsequent = s.invocations.slice(p.count).filter((r: Invocation) => r.nodeId === p.node)
    if (p.draft) {
      assert(subsequent.length > 0)
      assert.equal(subsequent[0].native.id, c.native.id)
      assert.equal(subsequent[0].native.threadId, c.native.threadId)
      assert(subsequent[0].native.resumed)
    } else if (!s.repairs?.length) assert.equal(subsequent.length, 0)
  }
  assert.equal(new Set(s.invocations.map((c: Invocation) => c.id)).size, s.invocations.length)
  assert(s.invocations.every((c: Invocation) => c.status === 'succeeded' && c.usage))
  // Pending provider invoices are not pending tool results. Check each
  // execution hold, and reconcile pending bills separately with the journal.
  const pendingBills = []
  const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  const ledger = db.prepare('SELECT invocation_id,phase FROM core_ledger').all()
  db.close()
  assert.equal(ledger.length, s.invocations.length)
  for (const c of s.invocations) {
    const holds = s.reservations.filter((h: Reservation) => h.invocationId === c.id)
    const journal = ledger.find((r) => r.invocation_id === c.id)
    assert(journal)
    assert.equal(
      holds.filter((h: Reservation) => h.unit === 'calls' && h.status === 'settled' && h.actualAmount === 1)
        .length,
      1
    )
    assert(
      s.executionLeases
        .filter((l: Lease) => l.invocationId === c.id)
        .every((l: Lease) => l.status === 'released')
    )
    for (const h of holds) {
      if (h.status === 'settled') continue
      assert.equal(h.unit, 'CNY')
      assert.equal(h.status, 'pending_settlement')
      assert.equal(journal.phase, 'pending_bill')
      assert(c.quote && c.billedMicros == null && c.usage)
      pendingBills.push(c.id)
    }
  }
  assert.equal(new Set(pendingBills).size, pendingBills.length)
  assert.equal(pendingBills.length, ledger.filter((r) => r.phase === 'pending_bill').length)
  assert.equal(new Set(s.plan.nodes.map((n: PlanNode) => s.assignments[n.id])).size, 3)
  const versions: Record<string, (string | null)[]> = {}
  for (const n of s.plan.nodes) {
    const call = s.invocations.find((c: Invocation) => c.attemptId === s.nodeStates[n.id].currentAttemptId)
    const checkpoint = path.join(dir, 'native/base', call.native.checkpointId)
    const manifest = JSON.parse(await readFile(path.join(checkpoint, 'manifest.json'), 'utf8'))
    assert.equal(manifest.id, call.native.checkpointId)
    for (const f of n.writeScope) {
      const value = s.outputs[n.id].files[f]
      if (value === null) {
        assert(
          s.project.fileOps.some(
            (op: { from: string; owner: string; resolver: string }) =>
              op.from === f && [op.owner, op.resolver].includes(n.id)
          )
        )
        assert(!Object.hasOwn(manifest.files, f))
        versions[f] ??= []
        versions[f].push(null)
        continue
      }
      const digest = hash(value)
      assert.equal(manifest.files[f].sha256, digest)
      const saved = await baselineBytes(path.dirname(checkpoint), manifest, f)
      assert.equal(hash(saved), digest)
      versions[f] ??= []
      versions[f].push(digest)
    }
  }
  for (const g of s.integration) {
    assert.equal(g.manual, 0)
    assert.equal(g.status, 'integrated')
    assert(g.conflicts >= required(g.file))
    if (fileOps) {
      const [first, second, last] = versions[g.file]
      assert.equal(first, null)
      assert.equal(typeof second, 'string')
      assert.equal(last, null)
      const to = fileOps.find((op: { from: string }) => op.from === g.file).to
      if (to) assert.equal(new Set(versions[to]).size, 2)
    } else assert.equal(new Set(versions[g.file]).size, 3)
  }
  assert.equal(s.buildResult.status, 'passed')
  assert.equal(s.testResult.status, 'passed')
  assert.equal(s.testResult.tests, 8)
  await save('proof', {
    pendingInvoices: pendingBills.length,
    processes: reports.map((r) => r.pid),
    status: s.status,
    runtime,
    originals: Object.keys(before).length - 1,
    versions,
    subjectHash: s.subjectHash,
    stops,
    integration: s.integration,
    build: s.buildResult,
    tests: s.testResult.tests,
    decisions: s.decisions.filter((d: { kind: string }) =>
      ['recovery', 'localValidation', 'toolContinuation'].includes(d.kind)
    ),
    repairs: s.repairs?.length ?? 0,
    final,
  })
  console.log('PASS two hard stops, preserved receipts and originals')
}

async function host(phase: number) {
  const { before } = await json('baseline')
  const load = (f: string) =>
    import(pathToFileURL(path.join(app, 'backend/src/orchestration', `${f}.mjs`)).href)
  const { createOrchestrationApi } = await load('api'),
    { bailianResources } = await load('ledger')
  const resources = await bailianResources(process.env)
  assert(resources?.direct)
  const base = '/api/orchestration/tasks',
    maxWallMs = 1200000
  const options = {
    dataFile: path.join(dir, 'tasks.json'),
    resources,
    env: { NEKO_CODEX_ENABLED: '1', NEKO_AGY_ENABLED: '1' },
    broadcast(kind: string, { event }: { event: { kind: string } }) {
      if (generating) return
      if (kind !== 'orchestration_event' || event.kind !== 'nativeReceipt' || phase === 2) return
      const s = state(),
        running = s.invocations.filter((c: Invocation) =>
          ['running', 'pending', 'unknown'].includes(c.status)
        )
      // Never kill another provider mid-request. Only stop at a fully journalled
      // turn with no other outstanding call and before reconciliation.
      if (running.length !== 1) return
      const [c] = running,
        data = s.localReceipts?.[c.id]?.data
      if (!data?.result.usage || (c.nodeId === 'work3') !== (phase === 1)) return
      const record = {
        pid: process.pid,
        at: Date.now(),
        call: c.id,
        agent: c.agentId,
        node: c.nodeId,
        usage: data.result.usage,
        draft: !!data.result.draft,
        count: s.invocations.length,
        calls: s.invocations.map((c: Invocation) => c.id),
        checkpointId: data.checkpointId,
      }
      writeFileSync(path.join(dir, `stop${phase}.json`), JSON.stringify(record, null, 2), { flag: 'wx' })
      assert(process.send)
      process.send({ stop: phase })
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000)
      process.exit(91)
    },
  }
  const api = observed
    ? await (await import('./observe-restart.mts')).withServer({ dir, app, phase, options })
    : createOrchestrationApi(options)
  async function req(url: string, body?: Record<string, unknown>) {
    const r = await api.handle(body ? 'POST' : 'GET', url, body)
    if (r.status >= 400) throw Error(`${r.body.code} ${r.body.error}`)
    return r.body
  }
  try {
    await api.start()
    await req('/api/orchestration/registry')
    async function applyPhase() {
      const { task } = await req(base, {
        title: track
          ? track.slice(8)
          : double && lifecycle
            ? '区间模块重构与中断恢复'
            : generating
              ? '流式对账与生成中恢复'
              : '多模块协作和中断复原',
        command,
        workspacePath: site,
        mode: 'smart',
        idempotencyKey: randomUUID(),
        planning: {
          engineering: true,
          native: true,
          files,
          references: await dependencies(site),
          test,
          ...(fileOps && { fileOps }),
        },
        team: {
          mode: 'fixed',
          size: 3,
          parallelism: 2,
          roles: { [ids[0]]: 'developer', [ids[1]]: 'frontend', codex: 'integrator' },
          alternates: [],
        },
        selection: { candidates: ids, preferred: ['codex'] },
        automation: { maxReworks: 2, autoDeliver: false },
        budgets: {
          maxWallMs,
          maxCalls: 36,
          maxIntegrationTokens: 180000,
          maxCost: { currency: 'CNY', amount: 0.5 },
        },
        unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] },
      })
      await save('task', { id: task.id })
    }
    if (!phase) {
      await applyPhase()
    }
    const { id } = await json('task'),
      route = `${base}/${id}`
    if (phase && observed) await api.notify('ready', id)
    let last: string | undefined
    if (generating) {
      assert(process.send)
      process.send({ watch: true })
    }
    for (let i = 0; i < 1250; i++) {
      await wait(1000)
      const { task: t } = await req(route),
        s = t.orchestration
      const calls = s.invocations.map((c: Invocation) => ({
        agent: c.agentId,
        step: c.nodeId,
        status: c.status,
        reason: c.reason,
        usage: c.usage,
        workspace: c.native?.id,
        resumed: c.native?.resumed,
      }))
      const summary = {
        phase,
        id,
        pid: process.pid,
        status: s.status,
        reason: s.blockedReason ?? s.failureReason,
        calls,
        checks: s.planning.checks,
        integration: s.integration,
        build: s.buildResult?.status,
        tests: s.testResult?.tests,
        repairs: s.repairs?.map((r: Repair) => ({ reason: r.reason, owners: r.owners })),
      }
      const line = JSON.stringify([
        phase,
        s.status,
        summary.reason,
        calls.length,
        calls.at(-1)?.agent,
        calls.at(-1)?.status,
        s.integration?.map((g: Integration) => [g.status, g.conflicts]),
      ])
      if (line !== last) {
        console.log(line)
        last = line
        await save(`report${phase}`, summary)
      }
      const body = { expectedUpdatedAt: t.updatedAt, idempotencyKey: randomUUID() }
      if (s.status === 'awaiting_approval') {
        assert.equal(phase, 0)
        assert.equal(t.workspacePath, site)
        assert.equal(s.project.test, test)
        assert.deepEqual(
          s.plan.nodes.map((n: PlanNode) => s.assignments[n.id]),
          ids
        )
        if (fileOps)
          assert.deepEqual(
            s.project.fileOps.map(
              ({ owner, resolver, ...op }: { owner: string; resolver: string; from: string; to?: string }) =>
                op
            ),
            fileOps
          )
        assert.deepEqual(
          s.plan.nodes.map((n: PlanNode) => n.writeScope.slice().sort()),
          scopes.map((a: string[]) => a.slice().sort())
        )
        assert.deepEqual(s.project.shared.map((g: Integration) => g.file).sort(), shared.slice().sort())
        assert(
          s.project.shared.every(
            (g: Integration) => g.resolver === 'work3' && g.writers.join() === 'work1,work2'
          )
        )
        if (!s.grants.length) {
          await req(`${route}/grants`, {
            ...body,
            reason: '仅隔离副本本轮验证',
            kind: 'unknown_quota',
            providerId: 'bailian',
            connection: resources.accounts[0],
            resourceKeys: [resources.direct.modelId],
            limits: { maxCalls: 24, maxWallMs },
            expiresAt: new Date(Date.now() + maxWallMs).toISOString(),
          })
          continue
        }
        if (observed) await api.notify('ready', id)
        await api.desktopProject({
          id,
          action: 'approval',
          body: {
            ...body,
            ...(fileOps && { confirmFileOps: true }),
            gate: 'plan',
            decision: 'approve',
            planVersion: s.planVersion,
            planHash: s.planHash,
          },
        })
      }
      async function handleAwaitingMergeApproval() {
        if (!generating) assert.equal(phase, 2)
        assert.equal(s.testResult.status, 'passed')
        assert.equal(s.testResult.tests, count)
        assert.equal(s.buildResult.status, 'passed')
        assert(
          s.integration.every(
            (g: Integration) => g.status === 'integrated' && !g.manual && g.conflicts >= required(g.file)
          )
        )
        assert.deepEqual(await snapshot(), before)
        await api.desktopProject({
          id,
          action: 'approval',
          body: {
            ...body,
            ...(fileOps && { confirmFileOps: true }),
            gate: 'merge',
            decision: 'approve',
            subjectHash: s.subjectHash,
          },
        })
      }
      if (s.status === 'awaiting_merge_approval') {
        await handleAwaitingMergeApproval()
      }
      async function handleCompleted() {
        if (observed) await api.notify('complete', id)
        return
      }
      if (s.status === 'completed') {
        return await handleCompleted()
      }
      if (['blocked', 'failed', 'cancelled', 'needs_revision', 'paused', 'awaiting_test'].includes(s.status))
        throw Error(line)
    }
    throw Error('acceptance timeout')
  } finally {
    await api.close()
  }
}
