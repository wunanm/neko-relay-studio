// External contract probes. Never write to the project or member workspaces.
import { readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import path from 'node:path'

const dir = path.resolve(process.argv[2]),
  root = path.resolve(import.meta.dirname, '../..'),
  site = path.join(dir, 'site')
const { before, files } = JSON.parse(await readFile(path.join(dir, 'baseline.json'), 'utf8'))
const [core, index, order, ticket, batch] = files
const original = await readFile(path.join(root, 'frontend/node_modules/zod', core), 'utf8')
assert.equal(createHash('sha256').update(original).digest('hex'), before[core])
const code = await readFile(path.join(site, core), 'utf8')
assert(code.replaceAll('\r\n', '\n').includes(original.trimEnd().replaceAll('\r\n', '\n')))
const refs = [
  [order, '../core/regexes.ts'],
  [ticket, '../core/regexes.ts'],
  [index, './order.ts'],
  [index, './ticket.ts'],
  [batch, './index.ts'],
]
for (const [file, ref] of refs)
  assert((await readFile(path.join(site, file), 'utf8')).includes(ref), `${file} -> ${ref}`)
const opts = {
  cwd: site,
  stdio: 'inherit' as const,
  windowsHide: true,
  timeout: 45000,
  env: { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir },
}
execFileSync(
  process.execPath,
  [
    path.join(root, 'frontend/node_modules/typescript/bin/tsc'),
    '--noEmit',
    '--strict',
    '--target',
    'ES2022',
    '--module',
    'ESNext',
    '--moduleResolution',
    'bundler',
    '--allowImportingTsExtensions',
    '--skipLibCheck',
    ...files,
  ],
  opts
)
const seed = randomBytes(4).readUInt32LE()
const probe = `
import assert from 'node:assert/strict';
import {inspect} from './src/v4/refs/batch.ts';
import * as z from './src/v4/core/regexes.ts';
let seed=+process.argv[1];
const next=n=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)%n);
for(let i=0;i<128;i++){
 const o='ORD-'+String(next(1000000)).padStart(6,'0');
 const t='TKT-'+String.fromCharCode(65+next(26),65+next(26))+String(next(10000)).padStart(4,'0');
 const u='98765432-fedc-4a98-babc-123456789012',l='01HZYZMRYQ3TKJEP15GN5E11QQ';
 const raw=Object.freeze([' '+t.toLowerCase(),o+' ',true,o.toLowerCase(),t+'X',t,null,l,u.toUpperCase(),l.toLowerCase(),u,'',Object.freeze([t])]);
 const expected={orders:[o,u],tickets:[t,l],invalid:[2,4,6,11,12],duplicates:[3,5,9,10]};
 for(let k=0;k<2;k++)assert.deepEqual(inspect(raw),expected);
 assert.equal(z.isOrderRef(o),true);assert.equal(z.isTicketRef(t),true);
 assert.equal(z.isOrderRef(' '+o),false);assert.equal(z.isTicketRef(t+' '),false);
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
  opts
)
const report = { strict: true, existingCode: true, refs, seed, randomCases: 128, repeat: 2, frozen: true }
await writeFile(path.join(dir, 'independent.json'), JSON.stringify(report, null, 2))
console.log('PASS strict types, existing source, 5 dependency edges, 128 frozen batches twice')
