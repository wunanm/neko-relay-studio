import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fixture,tasks,waitFor} from './fixture.mjs';
import {nativeEvent} from '../codexStream.mjs';
import {agyEvents} from '../agents.mjs';
import {createCatTeam} from './catAgents.mjs';
import {authorizeNative,runNativeStep,verifyNativeProject} from './native.mjs';

async function setup(t) {
  const project=await mkdtemp(path.join(tmpdir(),'neko-native-'));
  t.after(()=>rm(project,{recursive:true,force:true,maxRetries:4}));
  await writeFile(path.join(project,'index.mjs'),'export const value=1;\n');
  await writeFile(path.join(project,'run.test.mjs'),
    "import test from 'node:test';import assert from 'node:assert/strict';import {value} from './index.mjs';test('index.mjs',()=>assert.equal(value,50));");
  return project;
}

test('native / desktop consent → execution → live events → failed test → same session repair → manual delivery',async t=>{
  const project=await setup(t);
  const calls=[];
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const agent={agentId:'author',modelId:'sim',health:{status:'available'},capabilities:{tags:['text']},
    async run({kind}) {
      assert.equal(kind,'planner');
      return {status:'succeeded',summary:JSON.stringify({strategy:'team',deliverable:'project',taskType:'integration',
        difficulty:'medium',why:'修复数值',acceptance:['返回50'],
        steps:[{slot:1,duty:'developer',files:['index.mjs'],goal:'修复数值',after:[]}]})};
    },
    async runNative({native,prompt}) {
      const cwd=native.workspacePath;
      calls.push({cwd,thread:native.threadId,prompt});
      native.onThread('thread-test');
      native.onEvent({kind:'read',file:'index.mjs',status:'completed'});
      const file=path.join(cwd,'index.mjs');
      const old=await readFile(file,'utf8');
      if (calls.length===1) {
        started.resolve();
        await release.promise;
      }
      await writeFile(file,old.replace(/=\d+;/,calls.length===1?'=49;':'=50;'));
      let status='completed';
      try {
        const output=execFileSync(process.execPath,['--test','run.test.mjs'],
          {cwd,windowsHide:true,encoding:'utf8',env:{...process.env,NODE_TEST_CONTEXT:undefined}});
        assert.match(output,/# pass 1/);
      }
      catch { status='failed'; }
      native.onEvent({kind:'test',status});
      return {status:'succeeded',summary:'tested'};
    }};
  const {request,input,desktopProject,restart}=await fixture(t,null,{localAgents:[agent]});
  const {task}=await request(tasks,{...input,workspacePath:project,mode:'smart',
    planning:{engineering:true,native:true,proposeFiles:true,test:'run.test.mjs'},
    selection:{candidates:['author']},team:{mode:'fixed',roles:{author:'developer'},size:1,parallelism:1,alternates:[]},
    automation:{maxReworks:2,autoDeliver:true},budgets:{maxCalls:8}},201);
  const route=tasks+'/'+task.id;
  const plan=await waitFor(request,route,'awaiting_approval');
  const body={expectedUpdatedAt:plan.updatedAt,idempotencyKey:'grant',decision:'approve',gate:'plan',
    planVersion:plan.orchestration.planVersion,planHash:plan.orchestration.planHash};
  await request(route+'/approval',body,403);
  const approval=await desktopProject({action:'approval',id:task.id,body});
  assert.equal(approval.task.orchestration.policy.automation.autoDeliver,false);
  try {
    // Wait for the read event, never proceed on the timeout branch.
    await Promise.race([started.promise,new Promise((_,reject)=>
      setTimeout(()=>reject(Error('Native workspace did not reach the first read')),30000).unref())]);
    const live=(await request(route)).task.orchestration;
    assert.equal(live.invocations.at(-1).activity?.at(-1).kind,'read',JSON.stringify(live.invocations.at(-1)));
  } finally { release.resolve(); }
  // Two native runs, process teardown and acceptance can overlap other compiler suites on Windows.
  const ready=await waitFor(request,route,'awaiting_merge_approval',30000);
  assert.equal(calls.length,2);
  assert.equal(calls[0].cwd,calls[1].cwd);
  assert.notEqual(calls[0].cwd,project);
  assert.equal(calls[1].thread,'thread-test');
  assert.match(ready.orchestration.documents['index.mjs'],/=50/);
  assert.deepEqual(ready.orchestration.invocations.flatMap(c=>c.activity??[]).filter(e=>e.kind==='test').map(e=>e.status),['failed','completed']);
  await restart();
  const recovered=(await request(route)).task;
  assert.equal(recovered.orchestration.invocations.at(-1).native.threadId,'thread-test');
  assert.match(await readFile(path.join(project,'index.mjs'),'utf8'),/=1;/);
  const {task:amended}=await request(route+'/amend',{expectedUpdatedAt:recovered.updatedAt,idempotencyKey:'followup',
    note:'请再验证一次',maxCalls:8});
  await desktopProject({action:'approval',id:task.id,body:{...body,idempotencyKey:'followup-plan',
    expectedUpdatedAt:amended.updatedAt,planHash:amended.orchestration.planHash,planVersion:amended.orchestration.planVersion}});
  const confirmed=await waitFor(request,route,'awaiting_merge_approval');
  assert.equal(calls.length,3);
  assert.equal(calls[2].thread,'thread-test');
  assert.equal(calls[2].cwd,calls[0].cwd);
  assert.match(calls[2].prompt,/请再验证一次/);
  await request(route+'/approval',{expectedUpdatedAt:confirmed.updatedAt,idempotencyKey:'merge',decision:'approve',
    gate:'merge',subjectHash:confirmed.orchestration.subjectHash});
  assert.match(await readFile(path.join(project,'index.mjs'),'utf8'),/=50;/);
});

test('native / out-of-scope changes never become candidates; external edits invalidate delivery',async t=>{
  const project=await setup(t),home=await setup(t);
  const task={workspacePath:project,id:'t',orchestration:{project:{},invocations:[],outputs:{}}};
  task.orchestration.project.nativeBase=await authorizeNative(home,task,{baseline:{}},{});
  const opts={home,task,node:{id:'n',writeScope:['index.mjs'],dependsOn:[]},request:{},record(){},
    call:{id:'inv',agentId:'author'},agent:{async runNative({native}) {
      await writeFile(path.join(native.workspacePath,'extra.js'),'unexpected');
      return {status:'succeeded',summary:'ok'};
    }}};
  const result=await runNativeStep(opts);
  assert.equal(result.reason,'WRITE_OUT_OF_SCOPE');
  await writeFile(path.join(project,'other.js'),'external');
  await assert.rejects(verifyNativeProject(home,task),{code:'WORKSPACE_CHANGED'});
  const event=nativeEvent({type:'commandExecution',command:'node --test token=secret',exitCode:1},project,true);
  assert.deepEqual(event,{kind:'test',status:'failed'});
});

test('Agy / parallel sandbox workspaces keep separate sessions, checkpoints and scoped events',async t=>{
  const project=await setup(t),home=await setup(t);
  const task={workspacePath:project,id:'cats',orchestration:{project:{},invocations:[],outputs:{}}};
  task.orchestration.project.nativeBase=await authorizeNative(home,task,{baseline:{}},{});
  const paths=new Set();
  const cats=createCatTeam({
    detect:async()=>({neko:true}),models:async()=>cats.members.map(m=>({id:m.agentId})),
    quota:async()=>({text:'Gemini Models\tFive Hour Limit Remaining\t100%\nGemini Models\tWeekly Limit Remaining\t100%'}),
    async invoke({native,workspacePath,model}) {
      const emit=agyEvents(native);
      const id='cat-'+cats.members.findIndex(c=>c.agentId===model);
      if (native.threadId) assert.equal(native.threadId,id);
      emit({event:'init',conversation_id:id});
      emit({event:'step_update',step_update:{step_type:'thinking',text_delta:'never publish'}});
      emit({event:'step_update',step_update:{step_type:'tool',tool_name:'run_command',state:'COMPLETED'}});
      paths.add(workspacePath);
      await writeFile(path.join(workspacePath,'index.mjs'),'export default '+JSON.stringify(id));
      return {rawResponse:'done',usage:native.threadId?{input:105,output:22}:{input:100,output:20}};
    }
  });
  const invoke=async(agent,i)=>{
    const call={id:'call-'+task.orchestration.invocations.length+'-'+i,agentId:agent.agentId,modelId:agent.modelId};
    const events=[];
    const result=await runNativeStep({task,home,agent,call,
      node:{id:'step'+i,dependsOn:[],writeScope:['index.mjs']},request:{bindAccount:()=>true},
      record(session,event){ call.native={...session};events.push(event); }});
    assert.equal(result.status,'succeeded');
    assert.equal(result.nativeFiles['index.mjs'],'export default "cat-'+i+'"');
    assert.deepEqual(result.usage,call.native.resumed?{input:5,output:2}:{input:100,output:20});
    assert.doesNotMatch(JSON.stringify(events),/never publish/);
    assert.ok(events.some(e=>e.kind==='command'&&e.status==='completed'));
    return call;
  };
  const team=cats.members.slice(0,2);
  task.orchestration.invocations=await Promise.all(team.map(invoke));
  const next=await Promise.all(team.map(invoke));
  assert.equal(paths.size,2);
  assert.ok(next.every(c=>c.native.resumed));
  assert.match(await readFile(path.join(project,'index.mjs'),'utf8'),/=1;/);
});

test('native / host-enabled output directory provides a read-only dependency without private siblings',async t=>{
  const root=await setup(t);
  const {mkdir}=await import('node:fs/promises');
  await mkdir(path.join(root,'dist'));
  await writeFile(path.join(root,'dist/ref.mjs'),'export const ref=50;');
  await writeFile(path.join(root,'dist/.env'),'excluded');
  const author={agentId:'writer',modelId:'sim',health:{status:'available'},capabilities:{tags:['text']},
    async run(){return {status:'succeeded',summary:JSON.stringify({strategy:'team',deliverable:'project',
      taskType:'integration',difficulty:'medium',why:'use reference',acceptance:['value'],
      steps:[{slot:1,duty:'developer',files:['index.mjs'],goal:'update',after:[]}]})}},
    async runNative({native}){
      native.onThread('fixture-thread');
      const dir=path.join(native.workspacePath,'dist');
      assert.equal(await readFile(path.join(dir,'ref.mjs'),'utf8'),'export const ref=50;');
      await assert.rejects(readFile(path.join(dir,'.env')),{code:'ENOENT'});
      await writeFile(path.join(native.workspacePath,'index.mjs'),'export {ref as value} from "./dist/ref.mjs";');
      return {status:'succeeded',summary:'ok'};
    }};
  const {request,input,desktopProject}=await fixture(t,null,{localAgents:[author],fileOptions:{includeOutputs:['dist']}});
  const {task}=await request(tasks,{...input,workspacePath:root,mode:'smart',
    planning:{engineering:true,native:true,files:['index.mjs'],references:['dist/ref.mjs'],test:'run.test.mjs'},
    selection:{candidates:['writer']},team:{mode:'fixed',roles:{writer:'developer'},size:1,parallelism:1,alternates:[]},
    automation:{maxReworks:1,autoDeliver:false},budgets:{maxCalls:5}},201);
  const route=tasks+'/'+task.id;
  const plan=await waitFor(request,route,'awaiting_approval');
  await desktopProject({action:'approval',id:task.id,body:{expectedUpdatedAt:plan.updatedAt,idempotencyKey:'approve',
    decision:'approve',gate:'plan',planVersion:plan.orchestration.planVersion,planHash:plan.orchestration.planHash}});
  const done=await waitFor(request,route,'awaiting_merge_approval');
  assert.equal(done.orchestration.testResult.status,'passed');
});

test('Agy / a parallel author defers the joint build and preserves an invalid final receipt as unknown',async t=>{
 const home=await setup(t),project=await setup(t),file='index.mjs';
 const task={id:'collaboration',workspacePath:project,orchestration:{
   plan:{nodes:['a','b'].map(id=>({id,dependsOn:[],writeScope:[file]}))},
   project:{shared:[{file,writers:['a','b']}]},invocations:[],outputs:{}}};
 task.orchestration.project.nativeBase=await authorizeNative(home,task,{baseline:{}},{});
 let sent,calls=0;
 const cats=createCatTeam({detect:async()=>({neko:true}),models:async()=>cats.members.map(m=>({id:m.agentId})),
   quota:async()=>({text:'Gemini Models\tWeekly\t75%\tsoon\nGemini Models\tFive Hour\t80%\tsoon'}),
   invoke:async({handoffPrompt})=>{
     sent=handoffPrompt;calls++;
     const {parseNeko}=await import('../agents.mjs');
     return parseNeko(JSON.stringify({event:'result',result:{status:'ERROR',error:'internal diagnostics'}}));
   }});
 const agent=cats.members[0],call={id:'test',agentId:agent.agentId,modelId:agent.modelId};
 const result=await runNativeStep({task,home,agent,call,record(){},request:{prompt:'edit',bindAccount:()=>true},
   node:{id:'a',dependsOn:[],writeScope:[file]}});
 assert.equal(calls,1);
 assert.match(sent,/禁止调用终端/);
 assert.deepEqual(result,{status:'unknown',reason:'AGY_INVALID_RESULT'});
 assert.equal(await readFile(path.join(project,file),'utf8'),'export const value=1;\n');
});
