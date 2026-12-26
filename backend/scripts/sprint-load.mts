import { evidence } from './verification-evidence.mjs'
import type { Invocation } from './verification-evidence.mjs'
import { unpackTask } from './verification-evidence.mjs'
// Sustained, randomized release checks on the independently delivered code.
// Each child has a read-only filesystem allowlist and no provider credentials.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { readFile, writeFile } from 'node:fs/promises'
import { createOrchestrationApi } from '../src/orchestration/api.mjs'
import { src } from './lifecycle-case.mjs'
import path from 'node:path'
import assert from 'node:assert/strict'
const common = `
import assert from 'node:assert/strict';
let seed=Number(process.argv[1]),cases=0;
const key=process.argv[2],ms=+process.argv[3],start=performance.now();
const next=n=>((seed=Math.imul(1664525,seed)+1013904223>>>0)%n);
`
const csv = String.raw`
import * as mod from './src/v4/refs/batch.ts';
import {parseRows} from './src/v4/refs/index.ts';
const {exportReport,mergeReports,reconcile}=mod;
function* chunks(s){for(let j=0;j<s.length;){let size=next(67)+1;yield s.slice(j,j+size);j+=size}}
const quoted=s=>'"'+s.replaceAll('"','""')+'"';
do{
 const n=1+next(170),lines=[],accepted=[],rejected=[],fields=[];
 let totalCents=0;
 for(let i=0;i<n;i++){
   const cents=next(1000000000),order='ORD-'+String(i).padStart(6,'0'),ticket='TKT-'+(i%2?'AB':'CD')+String(i).padStart(4,'0');
   accepted.push({order,ticket,cents});totalCents+=cents;
   lines.push([order.toLowerCase(),ticket,String(Math.floor(cents/100))+'.'+String(cents%100).padStart(2,'0')].map(quoted).join(','));
   if(next(3)===0){lines.push(lines.at(-1));rejected.push({row:lines.length,reason:'duplicate'})}
   fields.push(['a"b','x,y','中文\n\r\n🧪'+next(99999),'']);
 }
 assert.deepEqual(parseRows(chunks(fields.map(row=>row.map(quoted).join(',')).join('\r\n'))),fields);
 const r=reconcile(chunks('\ufeff'+lines.join('\r\n')));
 assert.deepEqual(r,{accepted,rejected,totalCents});
 assert.deepEqual(reconcile(chunks(exportReport(r))),{accepted,rejected:[],totalCents});
 assert.deepEqual(mergeReports([r]).accepted,accepted);
 Object.freeze(r.accepted);Object.freeze(r);
 if(key==='refund'){
   const order=accepted[0].order;
   assert.equal(mod.refund(r,[order,order.toLowerCase()]).refundedCents,accepted[0].cents);
 }else if(key==='split'){
   const x=mod.split(r,[1,1,1]);assert.equal(x.reduce((a,b)=>a+b,0),totalCents);
   assert.equal(x[0],Math.ceil(totalCents/3));
 }else if(key==='compare')assert.deepEqual(mod.compare(r,r),{changed:[],added:[],removed:[],deltaCents:0});
 else if(key==='group')assert.equal(mod.group(r).reduce((a,b)=>a+b.cents,0),totalCents);
 else if(key==='rank'){
   const k=next(n+3);
   assert.deepEqual(mod.rank(r,k),[...accepted].sort((a,b)=>b.cents-a.cents).slice(0,k).map(a=>a.order));
 }
 else if(key==='partition')assert.deepEqual(mod.partition(r,next(3000000000)+1).flat(),accepted.map(a=>a.order));
 cases+=n;
}while(performance.now()-start<ms);
`
const range = `
import {createRequire} from 'node:module';
import path from 'node:path';
const require=createRequire(path.resolve('test.cjs'));
const load=dir=>['range','rangeRight','inRange'].map(n=>require(path.join(dir,n+'.js')));
const before=load(process.argv[4]),after=load(process.cwd()),within=after[2];
const num=()=>next(81)-40;
do{
 const a=num(),b=num(),step=num()%10,n=num();
 for(let j=0;j<2;j++){
   const expected=before[j](a,b,step);
   assert.deepEqual(after[j](a,b,step),expected);
   assert.equal(after[j].count(a,b,step),expected.length);
 }
 assert.equal(before[2](n,a,b),within(n,a,b));
 assert.equal(within.closed(n,a,b),Math.min(a,b)<=n&&n<=Math.max(a,b));
 const pairs=Array.from({length:12},()=>[num(),num()]);
 const counts=ps=>Array.from({length:80},(_,i)=>ps.filter(([a,b])=>Math.min(a,b)<=i-40&&i-40<Math.max(a,b)).length);
 const x=counts(pairs);
 if(key==='gaps'){
   const gaps=within.gaps(pairs,-40,40);
   assert.deepEqual(counts(gaps),x.map(n=>Number(!n)));
 }else if(key==='cover'){
   const peak=Math.max(...x);
   assert.deepEqual(within.cover(pairs),{length:x.filter(Boolean).length,peak,first:peak?x.indexOf(peak)-40:null});
 }else if(key==='intersect'){
   const split=pairs.slice(5),y=counts(split),z=counts(pairs.slice(0,5));
   assert.deepEqual(counts(within.intersect(pairs.slice(0,5),split)),y.map((n,i)=>Number(!!n&&!!z[i])));
 }else if(key==='schedule'){
   const picked=within.schedule(pairs);
   const dp=Array(81).fill(0);
   for(let i=1;i<=80;i++)dp[i]=Math.max(dp[i-1],...pairs.filter(([a,b])=>a!==b&&Math.max(a,b)===i-40).map(([a,b])=>dp[Math.min(a,b)+40]+1));
   assert.equal(picked.length,dp[80]);assert(Math.max(...counts(picked.map(i=>pairs[i])))<=1);
 }else if(key==='windowed'){
   const values=pairs.flat(),w=next(14)+1;
   assert.deepEqual(within.windowed(values,w),values.slice(w-1).map((_,i)=>[Math.min(...values.slice(i,i+w)),Math.max(...values.slice(i,i+w))]));
 }
 cases++;
}while(performance.now()-start<ms);
`
export async function exercise(dir: string, key: string, life: boolean, ms: number) {
  const site = path.join(dir, 'site'),
    original = path.resolve(import.meta.dirname, '../..', src)
  const seed = randomBytes(4).readUInt32LE(),
    started = Date.now()
  const code =
    common +
    (life ? range : csv) +
    '\nconsole.log(JSON.stringify({cases,elapsed:performance.now()-start,rss:process.memoryUsage().rss}))'
  const child = spawn(
    process.execPath,
    [
      '--permission',
      `--allow-fs-read=${site}`,
      `--allow-fs-read=${original}`,
      '--experimental-strip-types',
      '--input-type=module',
      '-e',
      code,
      String(seed),
      key,
      String(ms),
      original,
    ],
    {
      cwd: site,
      windowsHide: true,
      timeout: ms + 45000,
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir },
    }
  )
  let output = ''
  child.stdout.on('data', (b) => {
    output += b
  })
  const initialResult = { key, seed, started, reopens: 0 },
    result: typeof initialResult & { rows?: number; cases?: number; elapsed?: number } = initialResult
  const closed = once(child, 'close')
  // Exercise the product's actual cold-open API and terminal paging, not
  // just the generated library. Open only completed tasks.
  async function reopen() {
    const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
    const snapshot = () =>
      db
        .prepare(
          'SELECT invocation_id,input_tokens,output_tokens,phase FROM core_ledger ORDER BY invocation_id'
        )
        .all()
    const { id, orchestration: s } = unpackTask(db, db.prepare('SELECT body FROM core_tasks').get()?.body)
    assert.equal(s.status, 'completed')
    const bills = snapshot(),
      api = createOrchestrationApi({ dataFile: path.join(dir, 'tasks.json'), env: {}, broadcast() {} })
    try {
      await api.start()
      const base = `/api/orchestration/tasks/${id}`
      const { body } = await api.handle('GET', base)
      assert.equal(evidence(body).task.orchestration.status, 'completed')
      result.rows = 0
      for (const c of s.invocations.filter((c: Invocation) => c.native)) {
        let suffix = ''
        for (;;) {
          const { body: r } = await api.handle('GET', `${base}/terminal/${c.id}${suffix}`)
          assert(!r.missing && !r.degraded && r.invocationId === c.id)
          assert(Array.isArray(r.rows))
          result.rows += r.rows.length
          if (!r.older) break
          suffix = `/${r.rows[0].seq}`
        }
      }
      for (const [f, value] of Object.entries(s.documents)) {
        if (value === null) await assert.rejects(readFile(path.join(site, f)), { code: 'ENOENT' })
        else assert.equal(await readFile(path.join(site, f), 'utf8'), value)
      }
      assert.deepEqual(snapshot(), bills)
    } finally {
      await api.close()
      db.close()
    }
    result.reopens++
  }
  let failure: Error | undefined
  // During the load, exercise repeated Neko cold starts, pagination and
  // receipt reconciliation. Never trigger another paid member invocation.
  const pump = async () => {
    try {
      await reopen()
    } catch (e) {
      failure = e instanceof Error ? e : Error(String(e))
    }
  }
  let pending = pump(),
    busy = false
  const timer = setInterval(() => {
    if (!busy && !failure) {
      busy = true
      pending = pending.then(pump).finally(() => {
        busy = false
      })
    }
  }, 30000)
  try {
    const [status] = await closed
    assert.equal(status, 0)
  } finally {
    clearInterval(timer)
    await pending
  }
  if (failure) throw failure
  Object.assign(result, JSON.parse(output))
  assert(
    typeof result.cases === 'number' &&
      result.cases > 0 &&
      typeof result.elapsed === 'number' &&
      result.elapsed >= ms
  )
  await reopen()
  await writeFile(path.join(dir, `load-${seed}.json`), JSON.stringify(result, null, 2))
  return result
}
