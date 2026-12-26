import type { Reservation, Lease } from './verification-evidence.mjs'
import { unpackTask } from './verification-evidence.mjs'
// Post-run audit. Read only public counters and non-secret process evidence.
// Never launch a member, edit a project file, or infer a bill from an estimate.
import { DatabaseSync } from 'node:sqlite'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
import { verificationRoot } from './verification-temp.mjs'
const root = path.resolve(process.argv[2])
assert.equal(path.dirname(root), verificationRoot)
assert(/^double-[\w-]+$/.test(path.basename(root)))
const get = async (dir: string, n: string) => JSON.parse(await readFile(path.join(dir, `${n}.json`), 'utf8'))
const batch = await get(root, 'results'),
  cases = [],
  members: Record<string, Record<string, number>> = {},
  ids = new Set(),
  intervals = []
assert.equal(batch.runs.length, 3)
const inc = (obj: Record<string, number>, key: string, value = 1) => {
  obj[key] = (obj[key] ?? 0) + value
  return obj[key]
}
for (const r of batch.runs) {
  assert.equal(r.code, 0)
  assert.equal(path.dirname(r.dir), verificationRoot)
  const list =
    r.name === 'stability-run'
      ? (await get(r.dir, 'runs')).map(
          (e: {
            restored: boolean
            interrupted: boolean
            code: number
            check: number
            metrics: number
            name: string
          }) => {
            assert(e.restored && e.interrupted && e.code === 0 && e.check === 0 && e.metrics === 0)
            assert(/^[a-z]+$/.test(e.name))
            return [e.name, path.join(r.dir, e.name)]
          }
        )
      : [[r.name, r.dir]]
  for (const [name, dir] of list) {
    const m = await get(dir, 'metrics')
    const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
    try {
      const { id, orchestration: s } = unpackTask(db, db.prepare('SELECT body FROM core_tasks').get()?.body)
      const rows = db
        .prepare(`SELECT f.id,f.executor,f.attaches,f.sent,f.received,f.consumed,i.original,i.receiver,
        i.sealed,i.applying,i.recovered,l.phase,l.input_tokens,l.output_tokens,
        f.packet IS NULL AND i.reply IS NULL AND f.ticket IS NULL AND i.permit IS NULL AS clean
        FROM core_flights f JOIN core_inbox i ON f.id=i.id JOIN core_ledger l ON l.invocation_id=f.id`)
        .all()
      assert.equal(s.status, 'completed')
      assert.equal(s.invocations.length, rows.length)
      assert.equal(rows.length, db.prepare('SELECT count(*) AS n FROM core_ledger').get()?.n)
      const lines = db.prepare('SELECT invocation_id,seq FROM core_terminal ORDER BY id').all()
      const phases = {},
        agents: Record<string, Record<string, number>> = {},
        faults = []
      const audit = list.length === 1 ? await get(dir, 'audit') : null
      for (const c of s.invocations) {
        const f = rows.find((e) => e.id === c.id)
        assert(f && typeof f.phase === 'string')
        assert(!ids.has(c.id))
        ids.add(c.id)
        assert.equal(c.origin, 'measured')
        assert.equal(c.status, 'succeeded')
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
        assert.equal(f.input_tokens, c.usage.input)
        assert.equal(f.output_tokens, c.usage.output)
        assert.equal(
          s.reservations.filter(
            (h: Reservation) =>
              h.invocationId === c.id && h.unit === 'calls' && h.actualAmount === 1 && h.status === 'settled'
          ).length,
          1
        )
        assert(
          s.executionLeases
            .filter((l: Lease) => l.invocationId === c.id)
            .every((l: Lease) => l.status === 'released')
        )
        lines
          .filter((l) => l.invocation_id === c.id)
          .forEach((r, i) => {
            assert.equal(r.seq, i + 1)
          })
        inc(phases, f.phase)
        intervals.push([f.sent, f.sealed])
        for (const table of [members, agents]) {
          table[c.agentId] ??= {}
          const actor = table[c.agentId]
          inc(actor, 'calls')
          inc(actor, 'input', c.usage.input)
          inc(actor, 'output', c.usage.output)
          inc(actor, 'tokens', c.usage.input + c.usage.output)
          inc(actor, 'recovered', f.recovered)
        }
        if (f.recovered) {
          const stop = audit.stops.find((e: { call: string }) => e.call === c.id),
            old = audit.boots[stop.phase]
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
            local: f.executor,
            dispatchToKill: stop.killedAt - f.sent,
            exitToSeal: f.sealed - old.exit,
            exitToCheckpoint: f.received - old.exit,
          })
        }
      }
      assert.equal(Object.keys(agents).length, 3)
      assert.equal(
        Object.values(agents).reduce((n, a) => n + a.tokens, 0),
        m.totals.tokens
      )
      if (audit) assert.equal(faults.length, 3)
      cases.push({
        name,
        dir,
        id,
        calls: rows.length,
        tests: s.testResult.tests,
        repairs: s.repairs?.length ?? 0,
        terminal: lines.length,
        phases,
        agents,
        ...m.totals,
        faults,
        writebackRecovery: !audit,
      })
    } finally {
      db.close()
    }
  }
}
const totals = {}
for (const item of cases)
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
let latest = 0
for (const [from, to] of intervals.sort((a, b) => a[0] - b[0])) {
  inc(totals, 'providerWallMs', Math.max(0, to - Math.max(latest, from)))
  latest = Math.max(latest, to)
}
const summary = {
  runtime: batch.runtime,
  start: batch.start,
  elapsed: batch.runs.at(-1).end - batch.start,
  totals,
  members,
  cases,
}
await writeFile(path.join(root, 'summary.json'), JSON.stringify(summary, null, 2))
console.log(summary.elapsed, totals, members)
console.log(
  cases.map(({ name, calls, tests, repairs, tokens, phases }) => ({
    name,
    calls,
    tests,
    repairs,
    tokens,
    phases,
  }))
)
