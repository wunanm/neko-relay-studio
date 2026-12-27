import type { Reservation, Lease } from './verification-evidence.mts'
function requiredText(value: unknown) {
  assert(typeof value === 'string')
  return value
}
import { unpackTask } from './verification-evidence.mts'
// Black-box probes for completed, isolated runs. Never edit a member file.
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
const dir = path.resolve(process.argv[2]),
  site = path.join(dir, 'site')
const load = async (name: string) => JSON.parse(await readFile(path.join(dir, `${name}.json`), 'utf8'))
const { before } = await load('baseline')
const { src } = await import('./flight-case.mts')
const root = path.resolve(import.meta.dirname, '../..')
const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
const s = unpackTask(db, db.prepare('SELECT body FROM core_tasks').get()?.body).orchestration
const flights = db.prepare('SELECT * FROM core_flights').all()
const inbox = db.prepare("SELECT 1 FROM sqlite_master WHERE name='core_inbox'").get()
  ? db
      .prepare(
        'SELECT id,original,receiver,opened,sealed,applying,recovered,reply IS NULL AS cleared FROM core_inbox'
      )
      .all()
  : []
const ledgers = db.prepare('SELECT * FROM core_ledger').all()
const archive = db.prepare('SELECT invocation_id,seq FROM core_terminal ORDER BY id').all()
db.close()
assert.equal(s.status, 'completed')
const {
  boots,
  stops,
  trace,
}: {
  boots: { exit: number; ready: number; signal: string }[]
  stops: {
    call: string
    phase: number
    agent: string
    executor: number
    receiver?: number
    killedAt: number
    at: number
    sent: number
  }[]
  trace: { active: { id: string; sent: number }[] }[]
} = await load('timeline')
let references = 0
for (const c of s.invocations) {
  const f = flights.find((r) => r.id === c.id)
  assert(f?.executor && f.sent && f.received && f.consumed)
  assert(f.sent <= f.received && f.received <= f.consumed)
  assert.equal(f.packet, null)
  assert.equal(f.ticket, null)
  const posts = trace.flatMap((t) => t.active.filter((a) => a.id === c.id && a.sent).map((a) => a.sent))
  assert(posts.every((t) => t === f.sent))
  assert.equal(
    s.reservations.filter(
      (h: Reservation) =>
        h.invocationId === c.id && h.unit === 'calls' && h.status === 'settled' && h.actualAmount === 1
    ).length,
    1
  )
  assert(
    s.executionLeases
      .filter((l: Lease) => l.invocationId === c.id)
      .every((l: Lease) => l.status === 'released')
  )
  assert.equal(ledgers.filter((l) => l.invocation_id === c.id).length, 1)
  const lines = archive.filter((a) => a.invocation_id === c.id)
  lines.forEach((r, i) => {
    assert.equal(r.seq, i + 1)
  })
  if (c.requestId || c.receipt) references++
}
const timings = stops.map((r) => {
  const f = flights.find((v) => v.id === r.call),
    old = boots[r.phase],
    next = boots[r.phase + 1]
  assert(f && typeof f.sent === 'number' && typeof f.received === 'number' && typeof f.consumed === 'number')
  assert(f.received > old.exit)
  assert.equal(old.signal, 'SIGKILL')
  if (r.receiver) {
    const i = inbox.find((i) => i.id === r.call)
    assert(i && typeof i.opened === 'number')
    assert.equal(r.executor, i.original)
    assert.equal(r.receiver, i.receiver)
    assert.equal(i.recovered, 1)
    assert.notEqual(f.executor, i.original)
    assert.notEqual(f.executor, i.receiver)
    assert(i.cleared)
    assert(typeof i.applying === 'number' && typeof i.sealed === 'number')
    assert(
      i.opened <= f.sent &&
        i.sealed > r.killedAt &&
        i.sealed > old.exit &&
        i.applying >= i.sealed &&
        f.received >= i.applying
    )
  } else assert.equal(f.executor, r.executor)
  return {
    member: r.agent,
    worker: r.executor,
    ...(r.receiver && { receiver: r.receiver, finalizer: f.executor }),
    dispatchToKillMs: r.at - r.sent,
    exitToReadyMs: next.ready - old.exit,
    exitToReceiptMs: f.received - old.exit,
    availableAtStartup: f.received <= next.ready,
    receiptToSettlementMs: f.consumed - f.received,
  }
})
const hash = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex')
for (const [file, sha] of Object.entries(before)) {
  if (file !== 'refs.test.mjs') assert.equal(hash(await readFile(path.join(root, src, file))), sha)
  if (!Object.hasOwn(s.documents, file)) assert.equal(hash(await readFile(path.join(site, file))), sha)
}
for (const [file, text] of Object.entries(s.documents))
  assert.equal(hash(await readFile(path.join(site, file))), hash(requiredText(text)))
const seed = randomBytes(4).readUInt32LE()
const probe = String.raw`
import {reconcile,exportReport,mergeReports} from './src/v4/refs/batch.ts';
import {parseRows,parseCents} from './src/v4/refs/index.ts';
import assert from 'node:assert/strict';
let seed=+process.argv[1];
const next=n=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)%n);
function* chunks(text){
  for(let k=0;k<text.length;){const n=next(27)+1;yield text.slice(k,k+n);k+=n;if(!next(8))yield ''}
}
const quote=s=>'"'+s.replaceAll('"','""')+'"';
const cash=n=>Math.floor(n/100)+'.'+String(n%100).padStart(2,'0');
for(let i=0;i<256;i++){
 const rows=[],valid=[],accepted=[],rejected=[];
 let totalCents=0;
 for(let j=0;j<60;j++){
  const order='ORD-'+String(i*60+j).padStart(6,'0'),ticket='TKT-AG'+String(j).padStart(4,'0'),cents=next(1000000000);
  assert.equal(parseCents(cash(cents)),cents);
  const line=[order.toLowerCase(),' '+ticket+' ',cash(cents)];
  valid.push(line.map(quote).join(','));
  accepted.push({order,ticket,cents});totalCents+=cents;
  if(next(5)===0){
    valid.push(valid.at(-1));rejected.push({row:valid.length,reason:'duplicate'});
    valid.push([order,ticket,cash((cents+1)%1000000000)].join(','));rejected.push({row:valid.length,reason:'conflict'});
  }
  rows.push(['a, b','\r\n\n中文🪷'+next(2000),'a""z'+next(6),'']);
 }
 const encoded=rows.map(r=>r.map(quote).join(',')).join('\r\n');
 assert.deepEqual(parseRows(chunks(encoded)),rows);
 const data=reconcile(chunks('\ufeff'+valid.join('\r\n')));
 assert.deepEqual(data,{accepted,rejected,totalCents});
 const report=reconcile(chunks(exportReport(data)));
 assert.deepEqual(report,{accepted,rejected:[],totalCents});
 assert.deepEqual(mergeReports(Object.freeze([Object.freeze(report)])).accepted,accepted);
}
`
execFileSync(
  process.execPath,
  [
    '--experimental-strip-types',
    '--permission',
    `--allow-fs-read=${site}`,
    '--input-type=module',
    '-e',
    probe,
    String(seed),
  ],
  {
    cwd: site,
    env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir },
    stdio: 'inherit',
    windowsHide: true,
    timeout: 45000,
  }
)
const result = {
  seed,
  batches: 256,
  validRows: 256 * 60,
  quotedRows: 256 * 60,
  timings,
  observedRequestRefs: references,
  archive: archive.length,
  calls: flights.length,
  settledOnce: true,
  originalsUnchanged: Object.keys(before).length - 1,
  outputMatches: true,
}
console.log(JSON.stringify(result, null, 2))
await writeFile(path.join(dir, 'probes.json'), JSON.stringify(result, null, 2))
