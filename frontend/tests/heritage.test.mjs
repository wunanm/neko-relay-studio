import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';

const sha=data=>createHash('sha256').update(data).digest('hex');
// Changing the approved art calls for a gallery review before refreshing these fingerprints.
for(const [folder,extension,digest] of [
  ['public','webp','7a1276b38d42ac6c4653ebc88cfc71d9411fa2c06e5dde0b244d9782e4f87195']
]){
  test('artwork / preserve all 32 original '+extension+' sprites',()=>{
    const root=new URL('../'+folder+'/sprites/',import.meta.url);
    const names=readdirSync(root).filter(f=>f.endsWith('.'+extension)).sort();
    assert.equal(names.length,32);
    assert.equal(sha(names.map(n=>n+':'+sha(readFileSync(new URL(n,root)))+'\n').join('')),digest);
  });
}

test('artwork / package allowlist matches all 32 distributed sprites',()=>{
  const names=readdirSync(new URL('../public/sprites/',import.meta.url)).sort();
  const pack=readFileSync(new URL('../../desktop/scripts/runtimeFiles.mjs',import.meta.url),'utf8');
  const listed=[...pack.matchAll(/"sprites\/([a-z0-9-]+\.webp)"/g)].map(match=>match[1]);
  assert.equal(listed.length,32);
  assert.deepEqual(listed.sort(),names);
});
