import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openTurn} from './codexAgent.mjs';

test('Codex / retry an empty preflight once, preserve existing thread and dispatch exactly once',async()=>{
  const native={threadId:'same-thread'};
  let attempts=0,charges=0;
  const result=await openTurn({native,beforeTurn(){charges++;return true}},async r=>{
    assert.equal(r.native,native);
    if(++attempts===1)return null;
    assert(r.beforeTurn());
    return {turnId:'original'};
  },async ms=>assert.equal(ms,800));
  assert.equal(result.turnId,'original');assert.equal(attempts,2);assert.equal(charges,1);
  attempts=0;
  assert.equal(await openTurn({beforeTurn(){assert.fail()}},async()=>{attempts++;return null},async()=>{}),null);
  assert.equal(attempts,2);
});

test('Codex / no preflight retry once account check begins, on unknown errors, or after cancellation',async()=>{
  for(const authorized of [true,false]){
    let attempts=0;
    await openTurn({beforeTurn(){return authorized}},async r=>{
      attempts++;assert.equal(r.beforeTurn(),authorized);return null;
    },async()=>assert.fail());
    assert.equal(attempts,1);
  }
  const ctl=new AbortController();
  let attempts=0;
  await assert.rejects(openTurn({signal:ctl.signal},async()=>{attempts++;return null},async()=>ctl.abort()),{name:'AbortError'});
  assert.equal(attempts,1);
  await assert.rejects(openTurn({},async()=>{throw Error('unknown')},async()=>assert.fail()),/unknown/);
});
