import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture,tasks,waitFor} from './fixture.mjs';

test('room / notes, mentions, thread scope, private boundaries, no replay and restart',async t=>{
  const calls=[];
  const agents=['codex','local-text'].map(agentId=>({agentId,modelId:agentId+'-1',
    async run({prompt}){calls.push(prompt);return {status:'succeeded',summary:'answer '+calls.length,usage:{input:23,output:4}}}}));
  const {request,input,restart}=await fixture(t,undefined,{localAgents:agents});
  const {task}=await request(tasks,input,201);
  const path=tasks+'/'+task.id,room=path+'/room';
  const post=(args,status=200)=>request(room,{key:randomUUID(),...args},status);
  const root=randomUUID(),privateKey=randomUUID();
  await post({message:'one secret unrelated note'});
  await post({message:'topic one',key:root});
  assert.equal(calls.length,0);
  const ask={target:'codex',modelId:'codex-1',message:'请解释'};
  await post({...ask,peer:'codex',message:'private text',key:privateKey});
  await post({...ask,quote:privateKey},400);
  await post({...ask,peer:'local-text'},400);
  await post({...ask,modelId:'changed'},409);
  await post({...ask,context:true,contextAt:'old'},409);
  const key=randomUUID();
  const turn=await post({...ask,key,thread:root,context:true,contextAt:task.updatedAt});
  assert.equal(turn.messages.at(-1).sender,'codex');
  assert.match(calls[1],/topic one/);
  assert.match(calls[1],/检查项目/);
  assert.doesNotMatch(calls[1],/private text|unrelated note/);
  await post({...ask,key},409);
  const next=await post({...ask,target:'local-text',modelId:'local-text-1',thread:root,quote:key+'-reply',handoff:true});
  assert.match(calls[2],/answer 2/);
  assert.doesNotMatch(calls[2],/检查项目|private text|unrelated note/);
  assert.equal(next.messages.at(-2).kind,'handoff');
  await restart();
  assert.deepEqual(await request(room),next);
  assert.deepEqual((await request(path)).task.orchestration,task.orchestration);
  assert.deepEqual((await request('orchestration/search',{query:'private text'})).ids,[]);
  assert.deepEqual((await request('orchestration/search',{query:'unrelated note'})).ids,[task.id]);
  const {ledger}=await request(path+'/ledger');
  assert.equal(ledger.length,3);
  assert.ok(ledger.every(e=>e.inputTokens===23&&e.outputTokens===4));
  const {usage}=await request('orchestration/budgets');
  assert.equal(usage.day.calls,3);
  const {task:other}=await request(tasks,{...input,idempotencyKey:'other'},201);
  await request(tasks+'/'+other.id+'/room',{...ask,quote:key,key:randomUUID()},400);
  assert.equal(calls.length,3);
});
test('room / cancel remains visible, no second dispatch on reconnect',async t=>{
  let ready;
  const started=new Promise(resolve=>ready=resolve);
  const {request,input}=await fixture(t,undefined,{localAgents:[{agentId:'codex',modelId:'demo',
    run:({signal})=>new Promise(resolve=>{ready();signal.addEventListener('abort',()=>resolve({status:'unknown'}))})}]});
  const {task}=await request(tasks,input,201);
  const room=tasks+'/'+task.id+'/room';
  const key=randomUUID(),body={key,target:'codex',modelId:'demo',message:'test'};
  const running=request(room,body);
  await started;
  assert.equal((await request(room)).active,key);
  await request(room,{...body,key:randomUUID()},409);
  await request(room,{key,action:'cancel'});
  assert.equal((await running).messages.at(-1).kind,'notice');
  await request(room,body,409);
  assert.equal((await request(tasks+'/'+task.id+'/ledger')).ledger[0].phase,'pending_usage');
});
test('desktop archive / legacy running records remain byte-identical on launch and rejected edits',async t=>{
  const {mkdtemp,rm,writeFile,readFile}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const path=await import('node:path');
  const {createRelayServer}=await import('../server.mjs');
  const {tcpPort}=await import('../tcpPort.mjs');
  const root=await mkdtemp(path.join(tmpdir(),'neko-archive-')),file=path.join(root,'tasks.json');
  const original=JSON.stringify([{id:'old',workspacePath:root,command:'private',stage:'GPT_WORKING',codexRunning:true,
    updatedAt:new Date().toISOString(),timeline:[],artifacts:[],reviewChecklist:[]}]);
  await writeFile(file,original);
  const server=await createRelayServer({port:0,dataFile:file,projectRoot:root,env:{},seedDemo:false,
    orchestration:{memberHub:{file:path.join(root,'members.json'),bind(){}}}});
  t.after(async()=>{await server.shutdown();await rm(root,{recursive:true,force:true})});
  const base='http://127.0.0.1:'+tcpPort(server)+'/api/tasks';
  assert.equal((await (await fetch(base)).json()).tasks[0].legacyArchive,true);
  for(const [method,suffix] of [['POST',''],['PATCH','/old'],['POST','/old/chat'],['POST','/old/resume-team']]){
    const result=await fetch(base+suffix,{method,body:'{}',headers:{'Content-Type':'application/json'}});
    assert.equal(result.status,409);
  }
  assert.equal(await readFile(file,'utf8'),original);
});

test('consultation / HTTP, desktop member and room deliver the same opt-in records',async t=>{
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const path=await import('node:path');
  const {createRelayServer}=await import('../server.mjs');
  const {tcpPort}=await import('../tcpPort.mjs');
  const root=await mkdtemp(path.join(tmpdir(),'neko-chat-context-'));
  const seen=[];
  const server=await createRelayServer({port:0,dataFile:path.join(root,'tasks.json'),projectRoot:root,env:{},seedDemo:false,
    executeWorker:async req=>{
      const record=req.handoffPrompt.split('\n').find(line=>line.startsWith('项目记录 '));
      seen.push(JSON.parse(record.slice('项目记录 '.length)));
      return {rawResponse:'ok',usage:{input:10,output:2}};
    },
    orchestration:{localAgents:[{agentId:'local-text',providerId:'local',modelId:'demo',health:{status:'available'},
      capabilities:{tags:['text']},async run({prompt,kind}){
        if(kind==='consultation')seen.push(JSON.parse(prompt.split('\n').at(-1)).context);
        return {status:'succeeded',summary:'ok',usage:{input:2,output:1}};
      }}]}});
  t.after(async()=>{await server.shutdown();await rm(root,{recursive:true,force:true})});
  async function request(endpoint,body=undefined){
    const res=await fetch('http://127.0.0.1:'+tcpPort(server)+'/api/'+endpoint,
      body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
    const data=await res.json();assert.ok(res.ok,JSON.stringify(data));return data;
  }
  const {task}=await request(tasks,{workspacePath:root,idempotencyKey:'new',command:'context sample',title:'test',
    mode:'single',singleAgent:'local-text',approvalPolicy:{plan:'auto'}});
  const route=tasks+'/'+task.id;
  const ready=await waitFor(request,route,'awaiting_merge_approval');
  assert.equal(ready.collaborationRecords.length,1);
  for(const context of [false,true]){
    const args={context,contextAt:ready.updatedAt,message:'check',history:[]};
    await request('tasks/'+task.id+'/chat',{...args,model:'dsh',clientStreamId:randomUUID()});
    await server.memberChat({...args,taskId:task.id,id:'api-test',request:randomUUID(),prompt:JSON.stringify(args)},body=>{
      seen.push(JSON.parse(body.prompt).context);return {text:'ok',usage:{input:11,output:3}};
    });
    await request(route+'/room',{...args,target:'local-text',modelId:'demo',key:randomUUID()});
    for(const value of seen.slice(-3))assert.deepEqual(value,context?[task.command,...ready.collaborationRecords]:[]);
  }
  assert.equal(seen.length,6);
  assert.equal((await request(route+'/ledger')).ledger.filter(e=>e.kind==='consultation').length,6);
  assert.deepEqual((await request(route)).task.orchestration,ready.orchestration);
});
