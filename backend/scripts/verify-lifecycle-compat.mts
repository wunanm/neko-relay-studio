import { unpackTask } from './verification-evidence.mjs'
// Read-only, post-delivery comparison. No member sees this harness in the project.
import { DatabaseSync } from 'node:sqlite'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import assert from 'node:assert/strict'
import { src } from './lifecycle-case.mjs'

const dir = path.resolve(process.argv[2]),
  site = path.join(dir, 'site')
const original = path.resolve(import.meta.dirname, '../..', src)
const { before } = JSON.parse(await readFile(path.join(dir, 'baseline.json'), 'utf8'))
async function proof() {
  if (!process.argv.includes('--double'))
    return JSON.parse(await readFile(path.join(dir, 'proof.json'), 'utf8'))
  const db = new DatabaseSync(path.join(dir, 'orchestration.sqlite'), { readOnly: true })
  try {
    const { orchestration: s } = unpackTask(db, db.prepare('SELECT body FROM core_tasks').get()?.body)
    const final = { ...before }
    for (const [f, text] of Object.entries(s.documents)) {
      if (text === null) {
        delete final[f]
        await assert.rejects(readFile(path.join(site, f)), { code: 'ENOENT' })
      } else {
        assert(typeof text === 'string')
        final[f] = createHash('sha256').update(text).digest('hex')
      }
    }
    return { final, status: s.status }
  } finally {
    db.close()
  }
}
const { final, status } = await proof()
assert.equal(status, 'completed')
const hash = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex')
for (const [f, digest] of Object.entries(before)) {
  if (f === 'interval.test.cjs') continue
  assert.equal(hash(await readFile(path.join(original, f))), digest, f)
}
for (const [f, digest] of Object.entries(final))
  assert.equal(hash(await readFile(path.join(site, f))), digest, f)
const check = `
const assert=require('node:assert/strict');
const path=require('node:path');
const api=p=>['inRange','range','rangeRight'].map(n=>require(path.join(p,n+'.js')));
const original=api(process.argv[1]),candidate=api(process.argv[2]);
let seed=28341,legacy=0,features=0;
function num(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%201-100}
for(let i=0;i<2000;i++){
 const a=num(),b=num(),n=num(),s=num()%11;
 const args=[a,b,s];
 for(let j=1;j<=2;j++){
   const expected=original[j](...args);
   assert.deepEqual(candidate[j](...args),expected);
   assert.deepEqual(candidate[j](a),original[j](a));
   assert.deepEqual(candidate[j](String(a),String(b)),original[j](String(a),String(b)));
   legacy+=3;
   assert.equal(candidate[j].count(...args),expected.length);features++;
 }
 for(const x of [n,a,b]){
   assert.equal(candidate[0](x,a,b),original[0](x,a,b));legacy++;
   assert.equal(candidate[0].open(x,a,b),x>Math.min(a,b)&&x<Math.max(a,b));
   assert.equal(candidate[0].closed(x,a,b),x>=Math.min(a,b)&&x<=Math.max(a,b));features+=2;
 }
}
for(const f of candidate.slice(1)){
 assert.equal(f.count(0,2**34,2),2**33);features++;
}
console.log(JSON.stringify({legacy,features}));
`
const result = execFileSync(
  process.execPath,
  [
    '--permission',
    `--allow-fs-read=${original}`,
    `--allow-fs-read=${site}`,
    '--max-old-space-size=128',
    '-e',
    check,
    original,
    site,
  ],
  { windowsHide: true, timeout: 30000, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot } }
)
assert.deepEqual(JSON.parse(result), { legacy: 18000, features: 16002 })
console.log('PASS', result.trim())
