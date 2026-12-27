import { unpackTask } from '../../backend/src/orchestration/taskStorage.mts'
// Post-run audit. Read only public counters and non-secret process evidence.
// Never launch a member, edit a project file, or infer a bill from an estimate.
import { DatabaseSync } from 'node:sqlite'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { verificationRoot } from '../../backend/scripts/verification-temp.mts'
const root = path.resolve(process.argv[2])
assert.equal(path.dirname(root), verificationRoot)
const single = /^flight-[\w-]+$/.test(path.basename(root))
assert(single || /^double-[\w-]+$/.test(path.basename(root)))
const get = async (dir: string, n: string) => JSON.parse(await readFile(path.join(dir, `${n}.json`), 'utf8'))
async function singleRun() {
  const { runtime, started, elapsed, tests, build } = await get(root, 'audit')
  assert(tests > 0 && build === 'passed')
  const key = process.argv[3] ?? 'single'
  assert(/^[a-z]+$/.test(key))
  const seed = process.argv[4]
  if (seed) assert(/^\d+$/.test(seed))
  const load = seed ? await get(root, `load-${seed}`) : undefined
  return {
    runtime,
    start: started,
    runs: [{ key, start: started, end: started + elapsed, dir: root, code: 0, status: 'completed', load }],
  }
}
const batch = single ? await singleRun() : await get(root, 'results'),
  cases = [],
  members: Record<string, Record<string, number>> = {},
  ids = new Set(),
  receiptIds = new Set(),
  intervals = []
let last = batch.start
const gaps = []
assert(batch.runs.length > 0)
const inc = (obj: Record<string, number>, key: string, value = 1) => {
  obj[key] = (obj[key] ?? 0) + value
  return obj[key]
}
for (const r of batch.runs) {
  assert(Number.isInteger(r.code))
  assert.equal(path.dirname(r.dir), verificationRoot)
  assert(r.start >= last && r.end >= r.start)
  gaps.push(r.start - last)
  last = r.end
  if (r.load) {
    const proof = await get(r.dir, `load-${r.load.seed}`)
    assert.deepEqual(proof, r.load)
    assert.equal(proof.key, r.key)
    assert(proof.cases > 0 && proof.started >= last && proof.elapsed >= 15000 && proof.reopens >= 2)
    gaps.push(proof.started - last)
    last = proof.started + Math.floor(proof.elapsed)
  }
  if (r.name === 'stability-run') {
    const sealed = await get(r.dir, 'sealed')
    assert.deepEqual(sealed.log, await get(r.dir, 'runs'))
    assert.equal(sealed.id, (await get(r.dir, 'freeze')).id)
  }
  const list =
    r.name === 'stability-run'
      ? (await get(r.dir, 'runs')).map((e: { name: string }) => {
          assert(/^[a-z]+$/.test(e.name))
          return [e.name, path.join(r.dir, e.name), e]
        })
      : [[r.key, r.dir]]
  for (const [name, dir, entry] of list) {
    const m = await get(dir, 'metrics')
    const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
    try {
      const row = db.prepare('SELECT body FROM core_tasks').get()
      assert(row && typeof row.body === 'string')
      const { id, orchestration: s } = unpackTask(db, row.body)
      const rows = db
        .prepare(`SELECT f.id,f.executor,f.attaches,f.sent,f.received,f.consumed,i.original,i.receiver,
        i.sealed,i.applying,i.recovered,l.phase,l.input_tokens,l.output_tokens,
        f.packet IS NULL AND i.reply IS NULL AND f.ticket IS NULL AND i.permit IS NULL AS clean
        FROM core_flights f JOIN core_inbox i ON f.id=i.id JOIN core_ledger l ON l.invocation_id=f.id`)
        .all()
      assert.equal(s.status, entry ? m.status : r.status)
      assert.equal(s.invocations.length, rows.length)
      assert.equal(rows.length, db.prepare('SELECT count(*) AS n FROM core_ledger').get()?.n)
      const lines = db.prepare('SELECT invocation_id,seq FROM core_terminal ORDER BY id').all()
      const phases: Record<string, number> = {},
        agents: typeof members = {},
        faults = []
      const audit = entry ? null : await get(dir, 'timeline')
      if (r.load) assert.equal(r.load.rows, lines.length)
      for (const c of s.invocations) {
        const f = rows.find((e) => e.id === c.id)
        assert(f)
        assert(!ids.has(c.id))
        ids.add(c.id)
        assert.equal(c.origin, 'measured')
        if (c.providerCallState === 'definitely_not_executed') {
          assert(
            c.status === 'failed' && !c.usage && !f.sent && f.phase === 'released' && f.clean && f.consumed
          )
          assert(
            s.reservations
              .filter((r: { invocationId: string }) => r.invocationId === c.id)
              .every((r: { status: string }) => r.status === 'released')
          )
          assert(
            s.executionLeases
              .filter((l: { invocationId: string }) => l.invocationId === c.id)
              .every((l: { status: string }) => l.status === 'released')
          )
          inc(phases, String(f.phase))
          continue
        }
        const uncertain = c.status === 'unknown'
        if (uncertain) assert(!c.usage && f.phase === 'pending_usage' && s.status === 'blocked')
        else assert.equal(c.status, 'succeeded')
        const ref = c.requestId ?? c.receipt
        if (ref) {
          const key = `${c.agentId}:${ref}`
          assert(!receiptIds.has(key))
          receiptIds.add(key)
        }
        assert(
          typeof f.sent === 'number' &&
            typeof f.sealed === 'number' &&
            typeof f.applying === 'number' &&
            typeof f.received === 'number' &&
            typeof f.consumed === 'number' &&
            typeof f.recovered === 'number'
        )
        assert(
          f.clean &&
            f.sent &&
            f.sent <= f.sealed &&
            f.sealed <= f.applying &&
            f.applying <= f.received &&
            f.received <= f.consumed
        )
        assert.equal(f.input_tokens, c.usage?.input ?? null)
        assert.equal(f.output_tokens, c.usage?.output ?? null)
        const holds = s.reservations.filter(
          (h: { invocationId: string; unit: string }) => h.invocationId === c.id && h.unit === 'calls'
        )
        assert.equal(holds.length, 1)
        assert.equal(holds[0].status, uncertain ? 'pending_settlement' : 'settled')
        if (!uncertain) assert.equal(holds[0].actualAmount, 1)
        assert(
          s.executionLeases
            .filter((l: { invocationId: string }) => l.invocationId === c.id)
            .every((l: { status: string }) => l.status === (uncertain ? 'held' : 'released'))
        )
        lines
          .filter((l) => l.invocation_id === c.id)
          .forEach((r, i) => {
            assert.equal(r.seq, i + 1)
          })
        inc(phases, String(f.phase))
        intervals.push([f.sent, f.sealed])
        for (const table of [members, agents]) {
          table[c.agentId] ??= {}
          const actor = table[c.agentId]
          inc(actor, 'calls')
          inc(actor, 'recovered', f.recovered)
          if (uncertain) inc(actor, 'unconfirmed')
          else {
            inc(actor, 'input', c.usage.input)
            inc(actor, 'output', c.usage.output)
            inc(actor, 'tokens', c.usage.input + c.usage.output)
          }
        }
        if (f.recovered) {
          const stop = audit.stops.find((e: { call: string }) => e.call === c.id),
            old = audit.boots[stop.phase]
          assert(
            typeof f.attaches === 'number' &&
              f.attaches >= 1 &&
              stop.host === old.pid &&
              f.sent === stop.sent &&
              f.sent <= stop.killedAt
          )
          if (stop.receiverKilled) {
            const q = db.prepare('SELECT queried,matched,contract FROM core_lookup WHERE id=?').get(c.id)
            assert(
              q?.queried &&
                q.queried >= stop.killedAt &&
                q.matched !== null &&
                q.matched >= q.queried &&
                !q.contract
            )
            assert.equal(c.receiptSource, 'codex_thread_read')
          }
          assert.equal(stop.executor, f.original)
          assert.equal(stop.receiver, f.receiver)
          assert.notEqual(f.executor, f.original)
          assert.equal(f.recovered, 1)
          assert(f.sealed > stop.killedAt && f.sealed > old.exit && old.signal === 'SIGKILL')
          faults.push({
            agent: c.agentId,
            call: c.id,
            host: old.pid,
            executor: f.original,
            receiver: f.receiver,
            lookup: !!stop.receiverKilled,
            local: f.executor,
            dispatchToKill: stop.killedAt - f.sent,
            exitToSeal: f.sealed - old.exit,
            exitToCheckpoint: f.received - old.exit,
          })
        }
      }
      if (s.status === 'completed') assert.equal(Object.keys(agents).length, 3)
      assert.equal(
        Object.values(agents).reduce((n, a) => n + (a.tokens ?? 0), 0),
        m.totals.tokens
      )
      if (audit) assert.equal(faults.length, audit.stops.length)
      const completed = s.status === 'completed',
        writebackRecovery = !!(entry?.interrupted && entry.restored)
      if (writebackRecovery) {
        const stage = await get(dir, 'interrupted')
        assert(stage.pid > 1 && ['installed', 'recorded', 'verified'].includes(stage.phase))
      }
      const accepted =
        completed &&
        (entry
          ? writebackRecovery && entry.code === 0 && entry.check === 0 && entry.metrics === 0
          : r.code === 0 && faults.length === 3 && (single || !!r.load) && !r.loadFailed)
      cases.push({
        name,
        dir,
        id,
        calls: rows.length - (phases.released ?? 0),
        tests: s.testResult?.tests ?? 0,
        repairs: s.repairs?.length ?? 0,
        completed,
        accepted,
        reason: s.blockedReason,
        terminal: lines.length,
        phases,
        agents,
        ...m.totals,
        faults,
        writebackRecovery,
        load: (!entry && r.load) || undefined,
        loadFailed: r.loadFailed,
      })
    } finally {
      db.close()
    }
  }
}
const totals: Record<string, number> = {},
  phases: Record<string, number> = {}
for (const item of cases) {
  for (const key of [
    'calls',
    'tokens',
    'input',
    'output',
    'cached',
    'separateCacheReads',
    'estimateMicros',
    'terminal',
    'repairs',
    'tests',
  ])
    inc(totals, key, item[key] ?? 0)
  for (const [key, n] of Object.entries(item.phases)) {
    assert(typeof n === 'number')
    inc(phases, key, n)
  }
  inc(totals, 'delivered', +item.completed)
  inc(totals, 'first', +(item.completed && !item.repairs))
  inc(totals, 'accepted', +item.accepted)
  inc(totals, 'recovered', item.faults.length)
  inc(totals, 'writebacks', +item.writebackRecovery)
  inc(totals, 'lookups', item.faults.filter((e: { lookup?: boolean }) => e.lookup).length)
  inc(totals, 'loadMs', item.load?.elapsed ?? 0)
  inc(totals, 'reopens', item.load?.reopens ?? 0)
}
let latest = 0
for (const [from, to] of intervals.sort((a, b) => a[0] - b[0])) {
  inc(totals, 'dispatchMs', Math.max(0, to - Math.max(latest, from)))
  latest = Math.max(latest, to)
}
totals.projectMs = batch.runs.reduce((n: number, r: { start: number; end: number }) => n + r.end - r.start, 0)
totals.receiptIds = receiptIds.size
totals.longestGapMs = Math.max(...gaps)
totals.tasks = cases.length
if (single) assert.equal(totals.accepted, 1)
const summary = {
  runtime: batch.runtime,
  start: batch.start,
  elapsed: batch.elapsed ?? batch.runs.at(-1).end - batch.start,
  monotonic: batch.monotonic,
  totals,
  phases,
  members,
  cases,
}
await writeFile(path.join(root, 'audit-sprint.json'), JSON.stringify(summary, null, 2))
console.log(summary.elapsed, totals, phases, members)
console.table(
  cases.map(({ name, calls, tests, repairs, tokens, completed, accepted }) => ({
    name,
    calls,
    tests,
    repairs,
    tokens,
    completed,
    accepted,
  }))
)
