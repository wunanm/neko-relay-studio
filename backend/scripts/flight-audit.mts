import type { Invocation, Integration } from './verification-evidence.mts'
type Stop = {
  phase: number
  agent: string
  call: string
  executor: number
  receiver?: number
  killedAt?: number
  receiverKilled?: boolean
  accepted: boolean
  seq: unknown
}
import { unpackTask } from './verification-evidence.mts'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'

export async function drive({
  dir,
  app,
  before,
  snapshot,
  runtime,
  fingerprint,
  ids,
  files,
  double = false,
  lifecycle = false,
  triple = false,
  track,
  count,
}: {
  dir: string
  app: string
  before: Record<string, string>
  snapshot: () => Promise<Record<string, string>>
  runtime: string
  fingerprint: () => Promise<string>
  ids: string[]
  files: string[]
  double?: boolean
  lifecycle?: boolean
  triple?: boolean
  track?: string
  count?: number
}) {
  const save = (key: string, value: unknown) =>
    writeFile(path.join(dir, `${key}.json`), JSON.stringify(value, null, 2))
  const started = Date.now(),
    boots: Array<{ pid: number; at: number; ready?: number; exit?: number }> = [],
    stops: Stop[] = [],
    trace: object[] = []

  const state: { db?: DatabaseSync } = {}
  try {
    for (let phase = 0; phase < 4; phase++) {
      assert.equal(await fingerprint(), runtime)
      assert.deepEqual(await snapshot(), before)
      const child = fork(
        process.argv[1],
        [
          '--host',
          dir,
          String(phase),
          app,
          double ? '--double' : '--generating',
          ...(triple ? ['--triple'] : []),
          ...(track ? [track] : []),
        ],
        { windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }
      )
      assert(child.pid)
      const pid = child.pid
      const boot: { pid: number; at: number; ready?: number } = { pid, at: Date.now() }
      boots.push(boot)
      let timer: NodeJS.Timeout | undefined,
        kill = false,
        prior: string,
        last = 0
      child.on('message', (msg) => {
        if (!msg || typeof msg !== 'object' || !('watch' in msg) || !msg.watch) return
        state.db ??= new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
        const db = state.db
        db.exec('PRAGMA busy_timeout=5000')
        const ready = Date.now()
        boot.ready = ready
        const read = db.prepare(`SELECT f.id,owner,executor,receiver,sealed,sent,received,rev,attaches,
          json_extract(packet,'$.seq') as seq,json_extract(packet,'$.completion.turnId') IS NOT NULL AS complete,json_extract(packet,'$.session.threadId') IS NOT NULL AS thread,
          json_extract(packet,'$.requestId') IS NOT NULL AS accepted
          FROM core_flights f LEFT JOIN core_inbox i ON i.id=f.id WHERE consumed IS NULL`)
        timer = setInterval(
          () => {
            if (kill) return
            const active = read.all(),
              now = Date.now()
            const key = JSON.stringify(active)
            function matchesPriorNowLast() {
              return (
                key === prior &&
                now - last <
                  (active.some((r) => typeof r.sent === 'number' && !r.sealed && now - r.sent < 1600)
                    ? 120
                    : 1000)
              )
            }
            if (matchesPriorNowLast()) return
            prior = key
            last = now
            const s = unpackTask(db, db.prepare('SELECT body FROM core_tasks').get()?.body).orchestration
            const running = s.invocations.filter((c: Invocation) => c.status === 'running')
            trace.push({ at: now, phase, status: s.status, active })
            if (running.some((c: Invocation) => !active.some((r) => r.id === c.id && r.executor))) return
            function interruptActiveCall(r: Record<string, import('node:sqlite').SQLOutputValue>) {
              const c = running.find((a: Invocation) => a.id === r.id)
              if (
                typeof r.id !== 'string' ||
                typeof r.executor !== 'number' ||
                !c ||
                c.kind !== 'execution' ||
                typeof r.sent !== 'number' ||
                !r.sent ||
                r.received ||
                s.localReceipts?.[r.id] ||
                stops.some((p) => p.agent === c.agentId) ||
                now - ready < 600
              )
                return
              const i = ids.indexOf(c.agentId)
              const sent = r.sent,
                executor = r.executor
              function readyToInterrupt() {
                if (i === 0 && (!r.thread || now - sent < 200)) return
                if (i === 1 && (!r.thread || !r.seq)) return
                if (i === 2 && (!r.accepted || !r.seq)) return
                if (i < 0 || r.sealed || (triple && i === 2 && !r.complete)) return
                return true
              }
              if (!readyToInterrupt()) return

              const check = db.prepare('SELECT received FROM core_flights WHERE id=?').get(c.id)
              assert(check)
              if (check.received) return
              const initialMarker = {
                  phase,
                  at: Date.now(),
                  host: child.pid,
                  call: r.id,
                  agent: c.agentId,
                  node: c.nodeId,
                  executor: r.executor,
                  sent: r.sent,
                  rev: r.rev,
                  seq: r.seq,
                  accepted: !!r.accepted,
                  thread: !!r.thread,
                  receipt: false,
                  outstanding: running.map((c: Invocation) => c.id),
                },
                marker: typeof initialMarker & {
                  receiver?: number
                  receiverKilled?: boolean
                  killedAt?: number
                } = initialMarker
              function verifyOwnership() {
                const owned = db
                  .prepare(`SELECT f.owner,f.executor,i.original,i.receiver,f.pulse FROM core_flights f
                JOIN core_inbox i ON f.id=i.id WHERE f.id=? AND f.owner=? AND f.stop=0 AND f.received IS NULL
                AND f.sent IS NOT NULL AND i.sealed IS NULL AND f.consumed IS NULL`)
                  .get(c.id, pid)
                if (
                  !owned ||
                  owned.original !== r.executor ||
                  owned.executor !== r.executor ||
                  typeof owned.pulse !== 'number' ||
                  Date.now() - owned.pulse > 3000 ||
                  typeof owned.receiver !== 'number' ||
                  !owned.receiver ||
                  executor <= 1 ||
                  [process.pid, child.pid, owned.receiver].includes(executor)
                )
                  return
                marker.receiver = owned.receiver
                return true
              }
              if (double) {
                if (!verifyOwnership()) return
              }
              const executorPid = r.executor
              function interruptWorkers() {
                if (double) {
                  process.kill(executorPid, 'SIGKILL')
                  if (triple && i === 2) {
                    const target = db
                      .prepare(`SELECT i.receiver FROM core_flights f JOIN core_inbox i ON i.id=f.id
                    WHERE f.id=? AND f.owner=? AND f.executor=? AND f.consumed IS NULL AND i.sealed IS NULL
                    AND json_extract(f.packet,'$.completion.turnId')=json_extract(f.packet,'$.requestId')`)
                      .get(r.id, pid, r.executor)
                    if (
                      typeof target?.receiver === 'number' &&
                      target.receiver === marker.receiver &&
                      target.receiver > 1 &&
                      ![process.pid, r.executor, child.pid].includes(target.receiver)
                    ) {
                      process.kill(target.receiver, 'SIGKILL')
                      marker.receiverKilled = true
                    }
                  }
                  marker.killedAt = Date.now()
                }
                kill = true
                stops.push(marker)
                console.log('STOP before receipt', marker)
              }
              if (child.kill('SIGKILL')) {
                interruptWorkers()
              }
              return true
            }
            for (const r of active) {
              if (interruptActiveCall(r)) break
            }
          },
          triple ? 12 : 75
        )
      })
      const [code, signal] = await once(child, 'exit')
      clearInterval(timer)
      Object.assign(boot, { exit: Date.now(), code, signal })
      await save('timeline', { boots, stops, trace })
      if (!kill) {
        assert.equal(code, 0)
        break
      }
      assert(signal === 'SIGKILL' || code !== 0)
    }
    const { db: opened } = state
    assert(opened, 'host did not announce the database')
    const db = opened
    const task = unpackTask(db, db.prepare('SELECT body FROM core_tasks').get()?.body),
      s = task.orchestration
    assert.equal(s.status, 'completed')
    assert.equal(await fingerprint(), runtime)
    const finished = await snapshot(),
      want = { ...before }
    for (const f of files) {
      if (s.documents[f] === null) delete want[f]
      else want[f] = createHash('sha256').update(s.documents[f]).digest('hex')
    }
    assert.deepEqual(finished, want)
    assert.equal(s.testResult.tests, count ?? (double && lifecycle ? 8 : 14))
    assert.equal(s.buildResult.status, 'passed')
    assert(s.integration.every((g: Integration) => g.status === 'integrated' && !g.manual))
    const ledger = db.prepare('SELECT invocation_id,input_tokens,output_tokens,phase FROM core_ledger').all()
    const flights = db
      .prepare(`SELECT f.id,executor,original,receiver,sealed,applying,recovered,sent,received,consumed,attaches,
      reply IS NULL AND packet IS NULL AND ticket IS NULL AND permit IS NULL AS cleared
      FROM core_flights f LEFT JOIN core_inbox i ON f.id=i.id`)
      .all()
    assert.equal(flights.length, s.invocations.length)
    assert.equal(ledger.length, flights.length)
    const refs = new Set(),
      agents: Record<string, { calls: number; tokens: number }> = {},
      checks = []
    for (const c of s.invocations) {
      const f = flights.find((r) => r.id === c.id),
        l = ledger.find((r) => r.invocation_id === c.id)
      assert(f?.sent && f.received && f.consumed && l)
      assert.equal(c.status, 'succeeded')
      assert.equal(c.origin, 'measured')
      assert.equal(l.input_tokens, c.usage.input)
      assert.equal(l.output_tokens, c.usage.output)
      assert(f.cleared && f.sealed && f.applying)
      const ref = c.requestId ?? c.receipt
      if (ref) {
        assert(!refs.has(ref))
        refs.add(ref)
      }
      agents[c.agentId] ??= { calls: 0, tokens: 0 }
      const item = agents[c.agentId]
      assert(typeof l.input_tokens === 'number' && typeof l.output_tokens === 'number')
      item.calls++
      item.tokens += l.input_tokens + l.output_tokens
      checks.push({ ...f, agent: c.agentId, usage: c.usage, phase: l.phase, reference: !!ref })
    }
    function processStop(stop: Stop) {
      const f = flights.find((r) => r.id === stop.call)
      const ended = boots[stop.phase].exit
      assert(f && typeof f.received === 'number' && typeof ended === 'number')
      assert.equal(stop.executor, f.original)
      assert(typeof f.attaches === 'number' && f.attaches >= 1)
      if (double) {
        assert.equal(f.receiver, stop.receiver)
        assert.equal(f.recovered, 1)
        assert.notEqual(f.executor, f.original)
        assert(
          typeof f.sealed === 'number' &&
            typeof stop.killedAt === 'number' &&
            f.sealed > stop.killedAt &&
            f.sealed > ended
        )
        if (stop.receiverKilled) {
          const lookup = db
            .prepare('SELECT queried,matched,contract FROM core_lookup WHERE id=?')
            .get(stop.call)
          assert(lookup?.matched && lookup.queried && !lookup.contract)
          assert.equal(
            s.invocations.find((c: Invocation) => c.id === stop.call).receiptSource,
            'codex_thread_read'
          )
        }
      }
      assert(f.received > ended)
      assert(
        s.decisions.some(
          (x: { kind: string; invocationId: string }) =>
            x.kind === 'flightReattached' && x.invocationId === stop.call
        )
      )
    }
    for (const stop of stops) {
      processStop(stop)
    }
    const output = db.prepare('SELECT count(*) AS n FROM core_terminal').get()?.n
    const summary = {
      id: task.id,
      started,
      elapsed: Date.now() - started,
      taskMs: Date.parse(task.updatedAt) - Date.parse(task.createdAt),
      runtime,
      boots,
      stops,
      checks,
      agents,
      output,
      build: s.buildResult.status,
      tests: s.testResult.tests,
      repairs: s.repairs?.length ?? 0,
      conflicts: s.integration.map((g: Integration) => [g.file, g.conflicts, g.manual ?? 0]),
      tokens: Object.values(agents).reduce((a, r) => a + r.tokens, 0),
    }
    await save('audit', summary)
    console.log('PASS calls, ledger, process adoption, final tree', summary.tokens, summary.taskMs)
    if (triple)
      assert(
        stops.some((x) => x.receiverKilled),
        'No triple interruption observed'
      )
    if (double) assert.equal(stops.length, 3)
    assert(stops.length >= 2 && stops.some((r) => r.accepted && r.seq))
  } finally {
    state.db?.close()
  }
}
