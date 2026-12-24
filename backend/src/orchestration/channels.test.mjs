import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fixture,tasks,waitFor} from './fixture.mjs';
import {createCatTeam} from './catAgents.mjs';
import {channelDirectory} from './drivers/channelMembers.mjs';
import {installChannels} from './channels.mjs';
import {installRoom} from './room.mjs';

const index='orchestration/channels';
test('channels / persistent roster, no task or token on create, CAS, isolated profiles and direct history',async t=>{
 const calls=[];
 const localAgents=['codex','dsh','neko:gemini-4-carbon-medium','neko:gemini-4-carbon-high','neko:claude-opus-5-5-low','claude'].map(agentId=>({
   agentId,modelId:agentId.replace('neko:',''),async run(req){
     calls.push([agentId,req.reasoningEffort,req.prompt]);return {status:'succeeded',summary:'done',usage:{input:3,output:1}};
   }
 }));
 const {request,input,restart}=await fixture(t,undefined,{localAgents});
 const {people}=await request(index);
 assert.equal(people.length,4);
 const member=(id,effort='')=>{const p=people.find(p=>p.id===id);return {id,key:effort?p.options.find(o=>o.effort===effort).key:p.defaultKey}};
 const cc=member('claude'),gpt=member('codex','low'),fish=member('dsh','max');
 const create=async(members,kind='group')=>(await request(index,{action:'create',title:'test',members,kind})).channel;
 const c=await create([cc,gpt]),direct=await create([fish],'direct');
 assert.equal((await create([fish],'direct')).id,direct.id);
 assert.equal(c.tasks.length,0);
 const route=id=>index+'/'+id+'/room';
 const ask=(m,extra={})=>({target:m.id,optionKey:m.key,revision:1,message:'help',key:randomUUID(),...extra});
 const path=route(c.id);
 await request(path,{message:'local note',key:randomUUID(),revision:1});
 assert.equal(calls.length,0);
 await request(path,ask(fish),403);
 const msg=ask(cc);
 const r=await request(path,msg);assert.equal(r.channel.usage.tokens,4);
 assert.equal(r.messages.at(-1).profile.driverId,'Antigravity');
 assert.deepEqual(calls[0].slice(0,2),['neko:claude-opus-5-5-low','low']);
 await request(path,msg,409);
 await request(route(direct.id),ask(fish,{message:'private-only'}));
 await request(route(direct.id),ask(fish));
 assert.match(calls[2][2],/private-only/);
 assert.equal(calls[2][1],'max');
 assert.equal((await request(index+'/search',{query:'private-only'})).hits.length,0);
 assert.equal((await request(index+'/search',{query:'local note'})).hits[0].channelId,c.id);
 await request(path,ask(gpt,{quote:r.messages.at(-1).id,handoff:true}));
 assert.doesNotMatch(calls[3][2],/private-only|local note/);
 assert.equal(calls[3][1],'low');
 const edit={...c,action:'edit',members:[member('codex','high')]};
 await request(index,edit);await request(index,edit,409);
 await request(path,ask(gpt),409);
 await request(path,ask(gpt,{revision:2}),409);
 await request(path,ask(cc,{revision:2}),403);
 const {task}=await request(tasks,{...input,channelId:c.id},201);
 await request(path,ask(member('codex','high'),{revision:2,taskId:task.id}));
 await request(route(direct.id),ask(fish,{taskId:task.id}),403);
 assert.equal((await request(tasks+'/'+task.id+'/ledger')).ledger.length,1);
 await restart();
 const after=await request(path);
 assert.equal(after.channel.tasks[0].id,task.id);
 assert.equal(after.channel.usage.calls,3);
 assert.equal(after.receipts.length,3);
 assert.equal((await request(index)).channels.length,2);
 assert.equal(after.channel.members[0].key,member('codex','high').key);
 assert.equal((await request('orchestration/budgets')).usage.day.calls,5);
 assert.equal(calls.length,5);
});
test('channels / Claude quota independent from Gemini, default AGY, no CLI fallback',async()=>{
 const team=createCatTeam({detect:async()=>({neko:true}),models:async()=>[{id:'neko:claude-sonnet-5-5-medium',label:'Claude'}],
 quota:async()=>({text:'Gemini Models\tWeekly\t85%\nClaude and GPT models\tWeekly\t0%'})});
 await team.refresh(true);
 const {people}=channelDirectory([{agentId:'claude',modelId:'cli'},...team.claude]);
 assert.equal(people.length,1);
 const chosen=people[0].options.find(o=>o.key===people[0].defaultKey);
 assert.equal(chosen.driver,'Antigravity');assert.equal(chosen.ready,false);
});
test('channels / v4 messages and receipts survive repeated schema migration',()=>{
 const db=new DatabaseSync(':memory:');
 try{
 db.exec(`CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT); INSERT INTO core_tasks VALUES('a','{"title":"A"}');
 CREATE TABLE core_ledger(invocation_id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES core_tasks(id),
 grant_id TEXT,agent_id TEXT,provider TEXT,model TEXT,phase TEXT,input_tokens INTEGER,output_tokens INTEGER,
 reserved_micros INTEGER,estimate_micros INTEGER,receipt TEXT,snapshot TEXT,updated_at TEXT);
 INSERT INTO core_ledger VALUES('m','a',NULL,'dsh','p','m','usage_recorded',8,9,NULL,NULL,NULL,'{}','now');`);
 installRoom(db);
 db.exec("INSERT INTO core_room VALUES(3,'a','key','dsh',NULL,'user','dsh','ask',NULL,'private','now',0)");
 installChannels(db);installChannels(db);
 assert.equal(db.prepare('SELECT count(*) n FROM core_channels').get().n,1);
 assert.equal(db.prepare('SELECT input_tokens FROM core_ledger').get().input_tokens,8);
 assert.deepEqual([...Object.values(db.prepare('SELECT seq,channel_id,peer,text FROM core_room').get())],[3,'a','dsh','private']);
 assert.deepEqual(db.prepare('pragma foreign_key_check').all(),[]);
 }finally{db.close()}
});

test('channel text task pins the selected route and effort, rejects outsiders and stale settings',async t=>{
 const runs=[];
 const localAgents=['codex','neko:claude-sonnet-5-5-low','dsh'].map(agentId=>({agentId,modelId:agentId.replace('neko:',''),health:{status:'available'},capabilities:{tags:['text']},
  async run(req){runs.push([agentId,req.reasoningEffort]);return {status:'succeeded',summary:'answer',usage:{input:2,output:1}}}}));
 const {request,input}=await fixture(t,undefined,{localAgents});
 const {people}=await request(index);
 const members=people.filter(p=>p.id!=='dsh').map(p=>({id:p.id,key:p.id==='codex'?p.options.find(o=>o.effort==='high').key:p.defaultKey}));
 const {channel}=await request(index,{action:'create',title:'channel',kind:'group',members});
 const body={...input,mode:'single',channelId:channel.id,channelRevision:1,singleAgent:localAgents[1].agentId,approvalPolicy:{plan:'auto',merge:'required'}};
 await request(tasks,{...body,channelRevision:2},409);
 await request(tasks,{...body,singleAgent:'dsh'},403);
 for(const id of ['codex',localAgents[1].agentId]){
   const {task}=await request(tasks,{...body,singleAgent:id,idempotencyKey:randomUUID()},201);
   assert.equal(task.channelSeats[0].agentId,id);
   assert.equal(task.channelSeats[0].modelId,localAgents.find(a=>a.agentId===id).modelId);
   assert.equal(task.channelSeats[0].reasoningEffort,id==='codex'?'high':'low');
   const done=await waitFor(request,tasks+'/'+task.id,'awaiting_merge_approval');
   const call=done.orchestration.invocations[0],effort=id==='codex'?'high':'low';
   assert.equal(call.effort,effort);
   assert.equal(call.profile.reasoningEffort,effort);
   const db=new DatabaseSync(input.workspacePath+'/orchestration.sqlite',{readOnly:true});
   try{
     const {snapshot}=db.prepare('SELECT snapshot FROM core_ledger WHERE invocation_id=?').get(call.id);
     assert.deepEqual(JSON.parse(String(snapshot)).profile,call.profile);
   }finally{db.close()}
   const {dimensions}=await import('./experience.mjs');
   assert.notDeepEqual(dimensions(call,{},{}),dimensions({...call,profile:{...call.profile,reasoningEffort:'medium'}},{},{}));
 }
 assert.deepEqual(runs,[['codex','high'],['neko:claude-sonnet-5-5-low','low']]);
});

test('channel / parallel directed replies, streaming visibility, per-message cancellation and distinct receipts',async t=>{
 const releases=new Map();
 const agents=['codex','dsh','claude'].map(agentId=>({agentId,modelId:agentId,run:({signal,onDelta})=>new Promise(resolve=>{
   releases.set(agentId,()=>resolve({status:'succeeded',summary:'final answer',usage:{input:820,output:15,cacheRead:500,thinking:7}}));
   onDelta({type:'reasoning',textDelta:'private'});
   onDelta({type:'message_delta',textDelta:agentId+' partial'});
   signal.addEventListener('abort',()=>resolve({status:'unknown'}));
 })}));
 const {request}=await fixture(t,undefined,{localAgents:agents});
 const {people}=await request(index);
 const members=people.map(p=>({id:p.id,key:p.defaultKey}));
 const {channel:c}=await request(index,{action:'create',title:'test',kind:'group',members});
 assert.equal((await request(index+'/local')).channels[0].id,c.id);
 const url=index+'/'+c.id;
 const ask=m=>({target:m.id,optionKey:m.key,revision:1,message:'test',key:randomUUID()});
 const a=ask(members[0]),b=ask(members[1]);
 const first=request(url+'/room',a),second=request(url+'/room',b);
 for(let i=0;i<90&&releases.size!==2;i++)await new Promise(r=>setTimeout(r,15));
 const {activity}=await request(url+'/activity');
 assert.equal(activity.length,2);
 assert.equal(activity.find(x=>x.key===a.key).partial,'codex partial');
 await request(url+'/room',ask(members[0]),409);
 await request(url+'/room',ask(members[2]),409);
 await request(url+'/room',{message:'local',key:randomUUID(),revision:1});
 await request(url+'/room',{action:'cancel',key:a.key});
 await first;
 assert.equal((await request(url+'/activity')).activity.length,1);
 releases.get('dsh')();
 await second;
 const data=await request(url+'/room');
 assert.equal(data.channel.usage.calls,2);
 assert.equal(data.channel.usage.tokens,835);
 assert.equal(data.receipts[0].cached,500);
 assert.equal(data.receipts[0].thinking,7);
 assert.equal(data.activity.length,0);
 assert.equal(data.messages.filter(m=>m.kind==='reply').length,1);
 assert.equal((await request(index)).people.find(p=>p.id==='dsh').options.find(o=>o.key===b.optionKey).recent.min,835);
});
test('AGY / use a local tool-free preset only for consultation and retain usage breakdown',async t=>{
 const {consultationArgs,parseNeko}=await import('../agents.mjs');
 const fs=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
 const dir=await fs.mkdtemp(join(tmpdir(),'neko-light-test-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 assert.deepEqual(await consultationArgs(dir),['--agent','neko-consult']);
 const spec=await fs.readFile(join(dir,'.agents/agents/neko-consult.md'),'utf8');
 assert.match(spec,/excludeDefaultComponents: true/);
 assert.match(spec,/tools: \[\]/);
 assert.deepEqual(parseNeko(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'47',usage:{
  input_tokens:740,output_tokens:74,thinking_tokens:71,cache_read_tokens:0,total_tokens:814}}})).usage,
  {input:740,output:74,thinking:71,cacheRead:0,reportedTotal:814});
 const seen=[];
 const team=createCatTeam({detect:async()=>({neko:true}),models:async()=>[{id:'neko:claude-sonnet-5-5-low'}],
  quota:async()=>({text:'Claude\tWeekly\t100%'}),invoke:async p=>{seen.push(p.consultation);return {rawResponse:'47'}}});
 await team.refresh();
 for(const kind of ['consultation','execution'])await team.claude[0].run({kind,prompt:'test',bindAccount:()=>true});
 assert.deepEqual(seen,[true,false]);
});

test('approved read-only relay spends only on the selected next step and stops on done, replay, repeats or limit',async t=>{
 const calls=[];
 const localAgents=['codex','dsh','claude'].map(agentId=>({agentId,modelId:agentId,async run(req){
   assert.deepEqual(req.effectivePermissions.toolClasses,[]);
   assert.equal(req.kind,'consultation');
   calls.push(agentId);
   const next=agentId==='codex'?'dsh':'codex';
   const summary='answer '+agentId+'\n'+(req.prompt.includes('finish-now')&&agentId==='dsh'?'NEKO_DONE':
    'NEKO_NEXT '+JSON.stringify({to:next,question:'check '+next}));
   return {status:'succeeded',summary,usage:{input:12,output:2}};
 }}));
 const {request}=await fixture(t,undefined,{localAgents});
 const {people}=await request(index);
 const members=people.map(p=>({id:p.id,key:p.defaultKey}));
 const {channel:c}=await request(index,{action:'create',title:'relay',members,kind:'group'});
 const url=index+'/'+c.id+'/room';
 const msg=()=>({key:randomUUID(),message:'finish-now',target:'codex',optionKey:members[0].key,revision:1,relay:{members:members.slice(0,2),limit:5}});
 const first=msg();
 await request(url,{...first,relay:{...first.relay,limit:1000}},400);
 await request(url,{...first,context:true},400);
 await request(url,{...first,relay:{members:[members[0],{id:'dsh',key:'stale'}],limit:2}},400);
 assert.equal(calls.length,0);
 const result=await request(url,first);
 assert.deepEqual(calls,['codex','dsh']);
 assert.equal(result.receipts.length,2);
 assert.equal(result.messages[2].kind,'relay');
 assert.equal(result.messages[2].sender,'codex');
 assert.match(result.messages.at(-1).text,/2\/5.*完成/);
 await request(url,first,409);
 assert.equal(calls.length,2);
 const limited=await request(url,{...msg(),message:'continue',relay:{members,limit:2}});
 assert.match(limited.messages.at(-1).text,/2\/2.*上限/);
 const repeat=await request(url,{...msg(),message:'continue'});
 assert.match(repeat.messages.at(-1).text,/3\/5.*重复/);
 const no=await request(url,{...msg(),relay:undefined});
 assert.equal(no.receipts.length,8);
 const outside=await request(url,{...msg(),relay:{members:[members[0],members[2]],limit:2}});
 assert.match(outside.messages.at(-1).text,/授权范围/);
 assert.equal(calls.length,9);
});

test('stop a relay by its original request ID during a later step, even if the adapter returns a late handoff',async t=>{
 const calls=[];
 const localAgents=['codex','dsh'].map(agentId=>({agentId,modelId:agentId,async run({signal}){
   calls.push(agentId);
   if(agentId==='dsh')await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
   return {status:'succeeded',summary:'draft '+agentId+'\nNEKO_NEXT '+JSON.stringify({to:agentId==='codex'?'dsh':'codex',question:'review '+agentId}),usage:{input:34,output:3}};
 }}));
 const {request}=await fixture(t,undefined,{localAgents});
 const {people}=await request(index);
 const members=people.map(p=>({id:p.id,key:p.defaultKey}));
 const {channel:c}=await request(index,{action:'create',title:'stop',members,kind:'group'});
 const url=index+'/'+c.id, key=randomUUID();
 const result=request(url+'/room',{key,message:'read only',target:'codex',optionKey:members[0].key,revision:1,relay:{members,limit:5}});
 for(let i=0;i<100&&calls.length<2;i++)await new Promise(r=>setTimeout(r,15));
 assert.equal((await request(url+'/activity')).activity[0].relay.index,2);
 const active=await request(index+'/running');
 assert.deepEqual(active.relays[0].relay.members,['codex','dsh']);
 assert.equal(active.relays[0].relay.root,key);
 assert.equal(active.relays[0].channelId,c.id);
 await request('orchestration/recycle',{action:'channel',ids:[c.id]},409);
 assert.equal('partial' in active.relays[0],false);
 await request(url+'/room',{action:'cancel',key});
 const done=await result;
 assert.deepEqual((await request(index+'/running')).relays,[]);
 assert.deepEqual(calls,['codex','dsh']);
 assert.match(done.messages.at(-1).text,/停止等待/);
 assert.equal(done.messages.filter(m=>m.kind==='reply').length,1);
});

test('independent review is opt-in, bounded, blind, and cannot authorize another call',async t=>{
 const calls=[];
 let answer='成品\nNEKO_DONE',review='逐项检查，符合目标。\nNEKO_VERIFIED';
 const localAgents=['codex','dsh','claude'].map(agentId=>({agentId,modelId:agentId,async run(req){
   calls.push({agentId,prompt:req.prompt});
   const summary=agentId==='claude'?review:answer;
   return {status:'succeeded',summary,usage:{input:763,output:34,cached:1027,reportedTotal:797}};
 }}));
 const {request}=await fixture(t,undefined,{localAgents});
 const {people}=await request(index);
 const members=people.map(p=>({id:p.id,key:p.defaultKey}));
 const {channel}=await request(index,{action:'create',title:'review',members,kind:'group'});
 const url=index+'/'+channel.id+'/room';
 const send=(options={},status=200)=>request(url,{message:'原始要求',key:randomUUID(),target:'codex',optionKey:members[0].key,revision:1,
    relay:{members,limit:2,reviewer:'claude',...options}},status);
 await send({reviewer:'codex'},400);await send({reviewer:'outsider'},400);await send({maxChars:-1},400);
 await request(url,{key:randomUUID(),message:'历史泄露标记',revision:1});
 const data=await send();
 assert.deepEqual(calls.map(c=>c.agentId),['codex','claude']);
 assert.match(calls[1].prompt,/原始要求/);assert.match(calls[1].prompt,/成品/);
 assert.doesNotMatch(calls[1].prompt,/历史泄露标记|codex|NEKO_NEXT/);
 assert.equal(data.receipts[0].outcome,'reviewed');
 assert.equal(data.receipts[0].reportedTotal,797);
 assert.equal(data.receipts[0].cached,1027);
 assert.equal(data.channel.usage.tokens,1594);
 assert.equal(data.messages.at(-1).quote,data.messages.find(m=>m.text==='成品').id);
 review='缺少关键条件。\nNEKO_REVISE';
 assert.equal((await send()).receipts[0].outcome,'revision');
 review='继续交接\nNEKO_NEXT {"to":"dsh","question":"再检查"}';
 assert.equal((await send()).receipts[0].outcome,'invalid');
 assert.equal(calls.length,6);
 for(const [raw,expected] of [['成品\nNEKO_DONE','revision'],['要哪种？\nNEKO_ASK','decision'],['没有进展\nNEKO_STALLED','stalled'],['未完\nNEKO_LIMIT','limit'],['NEKO_DONE','invalid'],['继续\nNEKO_NEXT {"to":"claude","question":"跳过核对"}','limit']]){
   answer=raw;
   assert.equal((await send({maxChars:1})).receipts[0].outcome,expected);
 }
 answer='甲'.repeat(1201)+'\nNEKO_DONE';
 assert.equal((await send()).receipts[0].outcome,'manual');
 assert.equal((await send({reviewer:null})).receipts[0].outcome,'candidate');
 assert.equal(calls.length,14);
});

test('cancel during preflight must not dispatch or reserve a consultation',async t=>{
 const {createOrchestrationApi}=await import('./api.mjs');
 const {mkdtemp,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const path=await import('node:path');
 const root=await mkdtemp(path.join(tmpdir(),'neko-preflight-'));
 const probe=Promise.withResolvers(),started=Promise.withResolvers();
 let calls=0;
 const api=createOrchestrationApi({dataFile:path.join(root,'tasks.json'),env:{},broadcast(){},
  cardsAllowed(){started.resolve();return probe.promise},
  localAgents:['codex','dsh'].map(agentId=>({agentId,modelId:agentId,run(){calls++}}))});
 t.after(async()=>{probe.resolve(false);await api.close();await rm(root,{recursive:true,force:true})});
 const base='/api/'+index;
 const {people}=(await api.handle('GET',base+'/local')).body;
 const members=people.map(p=>({id:p.id,key:p.defaultKey}));
 const {channel}=(await api.handle('POST',base,{action:'create',title:'probe',members,kind:'group'})).body;
 const url=base+'/'+channel.id+'/room',key=randomUUID();
 const sending=api.handle('POST',url,{key,target:'codex',optionKey:members[0].key,revision:1,message:'test',cards:true,relay:{limit:2,members}});
 await started.promise;
 assert.equal((await api.handle('POST',url,{action:'cancel',key})).status,200);
 probe.resolve(false);
 assert.equal((await sending).body.code,'CANCELLED');
 assert.equal(calls,0);
 const snapshot=(await api.handle('GET',url)).body;
 assert.equal(snapshot.receipts.length,0);
 assert.equal(snapshot.messages.length,0);
});

test('bounded revision returns only to the author and a clean second review, with no repeat spending',async t=>{
 const calls=[],answers=[];
 const localAgents=['codex','dsh'].map(agentId=>({agentId,modelId:agentId,async run(req){
   calls.push({id:agentId,prompt:req.prompt});
   const next=answers.shift();
   return {status:'succeeded',summary:next,usage:next?.startsWith('unknown')?undefined:{input:210,output:10}};
 }}));
 const {request,restart}=await fixture(t,undefined,{localAgents});
 const members=(await request(index)).people.map(p=>({id:p.id,key:p.defaultKey}));
 const {channel}=await request(index,{action:'create',title:'revision',members,kind:'group'});
 const url=index+'/'+channel.id+'/room';
 const send=(options={},status=200)=>request(url,{message:'只提交最终稿',key:randomUUID(),target:'codex',optionKey:members[0].key,revision:1,
    relay:{members,limit:4,reviewer:'dsh',reworks:1,...options}},status);
 await send({limit:3},400);await send({reviewer:null},400);await send({reworks:8},400);
 answers.push('first draft\nNEKO_DONE','change to manual\nNEKO_REVISE','second draft\nNEKO_DONE','fixed\nNEKO_VERIFIED');
 const result=await send(),end=result.messages.at(-1);
 assert.deepEqual(calls.map(c=>c.id),['codex','dsh','codex','dsh']);
 assert.match(calls[2].prompt,/first draft/);assert.match(calls[2].prompt,/change to manual/);
 assert.match(calls[3].prompt,/首稿已提交且被退回/);
 assert.match(calls[3].prompt,/second draft/);assert.doesNotMatch(calls[3].prompt,/first draft|change to manual/);
 assert.equal(end.relay.tokens,880);assert.equal(end.relay.calls,4);assert.equal(end.relay.unknown,4);
 assert.equal(end.relay.reworks,1);assert.equal(end.relay.kind,'reviewed');
 assert.equal(result.messages.find(m=>m.id===end.relay.feedback).text,'fixed');
 await restart();assert.deepEqual((await request(url)).messages.at(-1).relay,end.relay);
 answers.push('first draft\nNEKO_DONE','change\nNEKO_REVISE','first draft\nNEKO_DONE');
 assert.equal((await send()).messages.at(-1).relay.kind,'stalled');
 assert.equal(calls.length,7);
 answers.push('123456\nNEKO_DONE','ok\nNEKO_DONE','good\nNEKO_VERIFIED');
 assert.equal((await send({maxChars:4})).messages.at(-1).relay.kind,'reviewed');
 assert.equal(calls.length,10);
 answers.push('x\nNEKO_DONE','unknown feedback\nNEKO_REVISE');
 assert.equal((await send()).messages.at(-1).relay.missing,1);
 assert.equal(calls.length,12);
 answers.push('大肥鱼\nNEKO_ASK','冲突\nNEKO_ASK {"question":"保留哪项？","options":["原文","长度"]}');
 assert.equal((await send()).messages.at(-1).relay.question,null);
 assert.deepEqual((await send()).messages.at(-1).relay.question,{prompt:'保留哪项？',options:['原文','长度']});
 assert.equal(calls.length,14);
 const resolveRound=(await request(url)).messages.at(-1).relay.root;
 const answer={resolveRound,revision:1,target:'codex',optionKey:members[0].key,message:'优先原文'};
 answers.push('已按原文处理');
 const resumed=await request(url,{...answer,key:randomUUID()});
 assert.equal(resumed.messages.at(-2).kind,'resume');
 assert.equal(resumed.messages.at(-2).quote,resolveRound);
 await request(url,{...answer,key:randomUUID()},409);
 await request(url,{...answer,key:randomUUID(),resolveRound:randomUUID()},400);
 assert.equal(calls.length,15);
});

test('recycle entries survive restart, reject mixed projects and busy rooms and restore as a group',async t=>{
 const route='orchestration/recycle';
 const localAgents=[{agentId:'codex',modelId:'test',capabilities:{tags:['text']},health:{status:'available'},run:async()=>{throw Error('no dispatch')}}];
 const {request,input,restart}=await fixture(t,undefined,{localAgents});
 const ids=[];
 for(let i=0;i<2;i++){
   const {task}=await request(tasks,{...input,mode:'single',singleAgent:'codex',idempotencyKey:randomUUID()},201);
   ids.push(task.id);
 }
 await request(route,{action:'project',ids,path:'wrong'},409);
 const {items}=await request(route,{action:'project',ids,path:input.workspacePath});
 assert.equal(items.length,2);assert.equal(items[0].batch,items[1].batch);
 await restart();
 assert.equal((await request(route)).items.length,2);
 assert.equal((await request(tasks+'/'+ids[0])).task.command,input.command);
 await request(route,{action:'task',ids:[ids[0]]},409);
 assert.deepEqual((await request(route,{action:'restore',batch:items[0].batch})).items,[]);
 await request(route,{action:'channel',ids:[ids[0]]},409);
 const {channel:c}=await request(index,{action:'create',kind:'group',title:'empty',members:[{id:'codex',key:(await request(index)).people[0].defaultKey}]});
 assert.equal((await request(route,{action:'channel',ids:[c.id]})).items[0].label,'empty');
});

test('channel learning only suggests single calls for repeated, comparable redundant handoffs',async()=>{
 const {relayAdvice}=await import('./relaySummary.mjs');
 const rows=new Map(),messages=[];
 for(let n=0;n<3;n++){
   rows.set(n,{generation:1,route:'r',kind:'candidate',tokens:560,calls:2,root:String(n),candidate:n+'b'});
   messages.push({id:n+'-reply',text:'正文。'},{id:n+'b',text:'正文'});
 }
 const group={learning:1,members:[{key:'r'}]};
 assert.deepEqual(relayAdvice(rows,messages,group),[{key:'r',rounds:3,same:3,mean:560}]);
 assert.deepEqual(relayAdvice(rows,messages,{...group,learning:2}),[]);
 rows.get(1).missing=1;
 assert.deepEqual(relayAdvice(rows,messages,group),[]);
});

test('delivery / separate speaker, count code points before review, never silently rewrite requested dialogue',async t=>{
 const {inspectDelivery,literals}=await import('./delivery.mjs');
 assert.deepEqual(literals('「连接中断，请重试」和“草稿已存在本机”').map(x=>x.count),[8,7]);
 const clean=(x,goal='写一句提示')=>inspectDelivery(x,'大肥鱼',goal,'text',4);
 assert.equal(clean('大肥鱼：重试').body,'重试');
 assert.equal(clean('重试\n——大肥鱼').body,'重试');
 assert.equal(clean('大肥鱼：重试','请保留「大肥鱼：重试」').changed,false);
 assert.equal(clean('大肥鱼：等等\n小龙：好').changed,false);
 assert.equal(clean('小龙：重试').changed,false);
 assert.equal(clean('😀，a\n').count,4);
 const seen=[],answers=[];
 const localAgents=['dsh','codex'].map(agentId=>({agentId,modelId:agentId,async run({prompt}){
  seen.push(prompt);return {status:'succeeded',summary:answers.shift(),usage:{input:9,output:1}};
 }}));
 const {request,restart}=await fixture(t,undefined,{localAgents});
 const members=(await request(index)).people.map(p=>({id:p.id,key:p.defaultKey}));
 const {channel}=await request(index,{action:'create',title:'delivery',members,kind:'group'});
 const url=index+'/'+channel.id+'/room';
 const send=(fields={},status=200)=>request(url,{key:randomUUID(),revision:1,message:'将「连接中断，请重试」改短',target:'dsh',
  optionKey:members.find(m=>m.id==='dsh').key,relay:{limit:2,reviewer:'codex',maxChars:2,members,...fields}},status);
 await send({format:'script'},400);
 answers.push('大肥鱼：重试\nNEKO_DONE','可直接使用。\nNEKO_VERIFIED');
 const result=await send({format:'line'});
 const end=result.messages.at(-1).relay;
 assert.equal(end.kind,'reviewed');assert.equal(end.chars,2);assert.ok(end.cleaned);
 assert.equal(end.measured[0].count,8);
 assert.match(seen[0],/计8字符/);
 assert.doesNotMatch(seen[1],/大肥鱼|dsh|NEKO_NEXT/);
 assert.match(seen[1],/"candidate":"重试"/);assert.match(seen[1],/"chars":2/);
 await restart();
 const candidate=(await request(url)).messages.find(m=>m.id===end.candidate);
 assert.equal(candidate.text,'重试');assert.equal(candidate.original,'大肥鱼：重试');
 for(const [format,answer] of [['line','重\n试'],['json','{!}'],['text','💡重试']]){
   answers.push(answer+'\nNEKO_DONE');
   assert.equal((await send({format,maxChars:format==='text'?2:10})).messages.at(-1).relay.kind,'revision');
 }
 assert.equal(seen.length,5);
 answers.push('大肥鱼：NEKO_DONE\nNEKO_DONE');
 assert.equal((await send()).messages.at(-1).relay.kind,'invalid');
});

test('channel / explicit single low effort only, no roster mutation, resumed cost persists',async t=>{
 const calls=[],answers=['重试','NEKO_ASK {"question":"保留哪一项？","options":["短","长"]}\nNEKO_DONE','已决定'];
 const localAgents=['codex','dsh','neko:gemini-4-carbon-medium','neko:gemini-4-carbon-low','neko:gemini-4-neon-low'].map(agentId=>({
   agentId,modelId:agentId.replace('neko:',''),async run(req){
    calls.push(req);return {status:'succeeded',summary:answers.shift(),usage:{input:20,output:3}};
   }}));
 const {request,restart}=await fixture(t,undefined,{localAgents});
 const people=(await request(index)).people;
 const members=people.map(p=>({id:p.id,key:p.defaultKey}));
 const {channel}=await request(index,{action:'create',title:'quick',members,kind:'group'});
 const url=index+'/'+channel.id+'/room';
 const model=name=>people.find(p=>p.id==='neko').options.find(o=>o.modelId===name).key;
 const quickKey=model('gemini-4-carbon-low');
 const msg={target:'neko',optionKey:model('gemini-4-carbon-medium'),revision:1,message:'测试'};
 const post=(args,status=200)=>request(url,{...msg,key:randomUUID(),...args},status);
 await post({quickKey:model('gemini-4-neon-low')},409);
 await post({quickKey:members[0].key},409);
 await post({quickKey,relay:{members,limit:2}},409);
 const quick=await post({quickKey});
 assert.equal(quick.receipts[0].effort,'low');assert.equal(quick.channel.members.find(m=>m.id==='neko').key,msg.optionKey);
 assert.doesNotMatch(calls[0].prompt,/NEKO_NEXT|history|context/);
 const root=randomUUID();
 const decision=await post({key:root,relay:{members,limit:2}});
 assert.equal(decision.messages.at(-1).relay.kind,'decision');
 assert.deepEqual(decision.messages.at(-1).relay.question.options,['短','长']);
 const resolved=await post({resolveRound:root,message:'按短的做'});
 assert.equal(resolved.receipts[0].effort,'medium');assert.equal(resolved.receipts[0].resume,root);
 await restart();
 const round=(await request(url)).messages.find(m=>m.id===root+'-end').relay;
 assert.equal(round.calls,2);assert.equal(round.tokens,46);assert.equal(round.continuationTokens,23);
 assert.equal(round.kind,'decision');assert.equal(round.author,'neko');assert.equal(calls.length,3);
});

test('extended blind review receives complete candidate, tolerates one fenced marker, never leaks roles or file payloads',async t=>{
 const draft='测试'.repeat(2200)+'结尾';
 const calls=[],answers=[draft+'\n```text\nNEKO_DONE\n```','已核对结尾\nNEKO_VERIFIED','read','ok'];
 const localAgents=['codex','dsh'].map(agentId=>({agentId,modelId:agentId,async run(req){
   calls.push(req.prompt);
   return {status:'succeeded',summary:answers.shift(),usage:{input:20,output:10}};
 }}));
 const {request}=await fixture(t,undefined,{localAgents});
 const members=(await request(index)).people.map(p=>({id:p.id,key:p.defaultKey,role:'私人职责'}));
 const {channel}=await request(index,{action:'create',title:'long',members,kind:'group'});
 const url=index+'/'+channel.id+'/room';
 const send=(extra,status=200)=>request(url,{message:'交稿',key:randomUUID(),target:'codex',optionKey:members[0].key,revision:1,...extra},status);
 const result=await send({relay:{extended:true,members,limit:2,reviewer:'dsh'}});
 assert.equal(result.messages.at(-1).relay.kind,'reviewed');
 assert.ok(calls[1].includes(draft));assert.doesNotMatch(calls[1],/私人职责/);
 await send({attachment:{name:'.env',text:'private'}},400);
 const view=await send({attachment:{name:'main.ts',text:'exampleContent'}});
 assert.match(calls[2],/exampleContent/);assert.match(calls[2],/私人职责/);
 assert.ok(!JSON.stringify(view.messages).includes('exampleContent'));
 await send({});assert.doesNotMatch(calls[3],/exampleContent/);
 const direct=(await request(index,{action:'create',title:'fresh',members:[members[0]],kind:'direct'})).channel;
 const ask=(message,fresh=false)=>request(index+'/'+direct.id+'/room',{key:randomUUID(),target:'codex',optionKey:members[0].key,revision:1,message,fresh});
 answers.push('responseA','responseB','responseC');
 await ask('onlyInA');await ask('onlyInB',true);await ask('onlyInC');
 assert.doesNotMatch(calls[5],/onlyInA|responseA/);
 assert.match(calls[6],/onlyInA/);
});

test('lean review requires complete text-only permissions and never changes visual or tool runs',async()=>{
 const {leanReview}=await import('./catAgents.mjs');
 const plain={kind:'review',effectivePermissions:{exec:'none',toolClasses:[]}};
 assert.equal(leanReview(plain),true);
 for(const extra of [{kind:'execution'},{kind:'visual_review'},{images:['file']},{orchestrationMcp:{}},
   {effectivePermissions:undefined},{effectivePermissions:{exec:'none',toolClasses:['read']}}]){
   assert.ok(!leanReview({...plain,...extra}));
 }
});

test('dead round is closed once without dispatch, live lease is respected and calls remain unknown',async()=>{
 const db=new DatabaseSync(':memory:');
 db.exec('CREATE TABLE core_tasks(id TEXT PRIMARY KEY,body TEXT);');
 const {installLedger}=await import('./ledger.mjs');
 const {createRoom}=await import('./room.mjs');
 installLedger(db);installRoom(db);installChannels(db);
 assert.equal(db.prepare('pragma user_version').get().user_version,1);
 db.exec("INSERT INTO core_channels VALUES('c','group','group',1,'','')");
 db.prepare('INSERT INTO channel_rounds VALUES(?,?,?,?,?,?)').run('root','c',123,null,4,JSON.stringify({kind:'incomplete',candidate:'draft'}));
 const room=createRoom();
 room.recover(db,{active:()=>true});
 assert.equal(db.prepare('SELECT count(*) n FROM core_room').get().n,0);
 for(let i=0;i<2;i++)room.recover(db,{active:()=>false});
 assert.equal(db.prepare('SELECT count(*) n FROM core_room').get().n,1);
 assert.equal(db.prepare('SELECT quote FROM core_room').get().quote,'draft');
 db.exec("DELETE FROM core_channels WHERE id='c'");
 assert.equal(db.prepare('SELECT count(*) n FROM core_room').get().n,0);
 db.close();
});

test('attachment is scoped to the explicit turn and removed after model return',async t=>{
 const {readFileSync,existsSync}=await import('node:fs');
 const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
 let file,received;
 const localAgents=['codex','dsh'].map(agentId=>({
   agentId,modelId:agentId,capabilities:{tags:['text'],inputTypes:agentId==='codex'?['text','image']:['text']},
   async run({images}){
     file=images[0];received=readFileSync(file,'base64');
     return {status:'succeeded',summary:'image',usage:{input:1,output:1}};
   }
 }));
 const {request}=await fixture(t,undefined,{localAgents});
 const members=(await request(index)).people.map(p=>({id:p.id,key:p.defaultKey}));
 const {channel}=await request(index,{action:'create',title:'image',members,kind:'group'});
 const send=(target,status=200)=>request(index+'/'+channel.id+'/room',{key:randomUUID(),target,revision:1,
   optionKey:members.find(m=>m.id===target).key,message:'看图',attachment:{name:'dot.png',image}},status);
 await send('dsh',400);
 const result=await send('codex');
 assert.equal(received,image);assert.equal(existsSync(file),false);
 assert.equal(result.channel.usage.calls,1);assert.ok(!JSON.stringify(result).includes(image));
});
