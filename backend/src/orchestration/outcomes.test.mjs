import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createApiStore} from './apiStore.mjs';
import {dimensions,summarize} from './experience.mjs';
import {taskOutcome} from './outcomes.mjs';
import {assignPlan} from './scheduler.mjs';
import {compactFiles} from './project.mjs';
import {compactRefs} from './projectContext.mjs';
import {toolPrompt,visibleFiles} from './engineering.mjs';

const node={id:'work',role:'developer',duty:'frontend',difficulty:'low',capabilities:['text'],dependsOn:[],writeScope:['a.js']};
const plan={taskType:'bug_fix',strategy:'team',complexity:'low',nodes:[node]};
const at='2026-12-16T00:00:00.000Z';
const agent=agentId=>({agentId,modelId:agentId,health:{status:'available'},capabilities:{tags:['text']},run(){}});
function task(id,origin='measured'){
  const call={...agent('alice'),providerId:'local',origin,id:'c'+id,attemptId:'a'+id,nodeId:'work',status:'succeeded',
    startedAt:at,endedAt:'2026-12-16T00:00:01.000Z',usage:{input:200,output:30,cached:100},billedMicros:240,
    promptBytes:600,contextBytesSaved:100};
  return {id,title:'sample',createdAt:at,updatedAt:'2026-12-16T00:00:07.000Z',orchestration:{
    plan,planVersion:1,status:'completed',mode:'smart',project:{test:'x'},policy:{preference:'economy'},
    subjectHash:'version',attempts:[{id:call.attemptId,agentId:'alice',planVersion:1,nodeId:'work',
      observations:[{planVersion:1,evidenceId:'e',file:'a.js',status:'passed'}]}],
    nodeStates:{work:{currentAttemptId:call.attemptId,status:'succeeded'}},invocations:[call],
    evidence:[{id:'e',kind:'automated_test',gateId:'node_test',validity:'valid',planVersion:1,status:'passed',source:'engine',subject:{treeHash:'version'}}],
    events:[{actor:'local-user',kind:'create'},{actor:'desktop',kind:'approval'},{actor:'engine',kind:'approval'}]}};
}

test('任务对照按来源、类型、难度和验收方式分组，排除自己，重建与暂停保持隔离',async t=>{
  const store=createApiStore(':memory:');
  await store.open();
  t.after(()=>store.close());
  const reference=task('ref'),sim=task('sim','simulation'),legacy=task('old','legacy'),other=task('different');
  other.orchestration.plan={...plan,complexity:'high',nodes:[{...node,difficulty:'high'}]};
  const example=task('another');
  example.orchestration.repairs=[{reason:'node_test'}];
  example.orchestration.invocations[0].usage=undefined;
  for(const row of [reference,sim,legacy,other,example,example])store.commit(null,null,()=>row);
  const ex=store.experience;
  const compare=()=>ex.compare(reference);
  const {current,baseline,groups}=compare();
  assert.equal(current.first,true);
  assert.equal(current.interventions,1);
  assert.equal(current.tokens,230);
  assert.equal(current.elapsedMs,7000);
  assert.equal(current.cached,100);
  assert.equal(baseline.count,1);
  assert.equal(baseline.verified,1);
  assert.equal(baseline.passed,0);
  assert.equal(baseline.billedMicros.value,240);
  assert.deepEqual(baseline.tokens,{value:null,n:0});
  assert.equal(groups[0].reworks.value,1);
  const lookup=(origin,duty='frontend')=>ex.lookup({...agent('alice'),origin},{...node,duty},plan).profile;
  assert.equal(lookup('measured').tasks,2);
  assert.equal(lookup('simulation').tasks,1);
  assert.equal(lookup('measured','backend'),null);
  const change=action=>ex.change({action,expectedRevision:ex.report().revision,confirmed:true});
  change('disable');assert.equal(compare().baseline.count,0);
  change('enable');change('rebuild');assert.equal(compare().baseline.count,1);
  change('reset');change('rebuild');assert.equal(compare().baseline.count,0);
});

test('中间工具、返工与最终交付合并为一次工作量，缺失用量与费用不能补零',()=>{
  const sample=task('measure');
  const s=sample.orchestration;
  const missing={...s.invocations[0],usage:undefined,quote:{},billedMicros:undefined};
  s.invocations.push(missing);
  assert.equal(taskOutcome(sample).tokens,null);
  assert.equal(taskOutcome(sample).billedMicros,null);
  const base={group:dimensions(agent('a'),node,plan),taskId:'work',nodeId:'A',at,elapsedMs:100,tokens:60,billedMicros:10};
  const profile=summarize(['failed','unverified','passed'].map((outcome,i)=>({...base,outcome,rework:i>0})));
  assert.deepEqual([profile.items,profile.firstItems,profile.medianMs,profile.medianTokens,profile.medianMicros],[1,0,300,180,30]);
});

test('区分验收类型、执行路径、审批与额外干预，零元账单仍有回执',async t=>{
  const store=createApiStore(':memory:');
  await store.open();
  t.after(()=>store.close());
  const sample=task('view'),native=task('native'),snapshot=task('snapshot');
  native.orchestration.project.nativeBase={};
  const s=sample.orchestration;
  s.events.push({actor:'phone:example',kind:'test'},{actor:'desktop',kind:'amend'},{actor:'engine',kind:'recover'});
  s.invocations[0].billedMicros=0;
  for(const row of [native,snapshot])store.commit(null,null,()=>row);
  const {current,groups,baseline}=store.experience.compare(sample);
  assert.equal(current.execution,'snapshot');
  assert.equal(current.billed,1);
  assert.equal(current.billedMicros,0);
  assert.equal(current.approvals,1);
  assert.equal(current.adjustments,2);
  assert.equal(baseline.count,2);
  assert.deepEqual(groups.map(g=>g.execution).sort(),['native','snapshot']);
  for(const [check,project] of Object.entries({functions:{python:true},pytest:{python:true,pytest:{}},
    go:{projectTests:{id:'go'}},rust:{projectTests:{id:'rust'}},mixed:{projectTests:{id:'mixed'}}})){
    Object.assign(s,{project});
    assert.equal(taskOutcome(sample).check,check);
    assert.equal(store.experience.compare(sample).baseline.count,0);
  }
  s.invocations[0].usage.input=null;
  assert.equal(taskOutcome(sample).tokens,null);
});

test('同类实扣优先于用量，证据不足不推定更便宜，用户指定成员优先',()=>{
  const choose=(priced,coverage,preferred=[])=>{
    const people=['a','b'].map((id,i)=>({...agent(id),explicit:priced,
      experienceFor:()=>({enabled:true,profile:{tasks:5,history:.6,tokenTasks:coverage,costTasks:coverage,
        medianTokens:i?200:1000,medianMicros:i?900:100}})}));
    return assignPlan(plan,{selection:{preferred},planVersion:0,authorizedApis:['a','b'],policy:{preference:'economy'}},people).decisions[0];
  };
  assert.equal(choose(false,2).candidates[0].economySource,'access');
  assert.equal(choose(false,3).agentId,'b');
  assert.equal(choose(true,3).agentId,'a');
  assert.equal(choose(true,3).candidates[0].economySource,'cost');
  assert.equal(choose(true,3,['b']).agentId,'b');
});

test('相同引用和工具预览只发送一次，预览以外的行保留原文',()=>{
  const text='abc'.repeat(120),stats={saved:0};
  const refs=compactRefs(['x','y','z'].map((file,i)=>({file,line:i+1,text:i===2?text+'!':text})),stats);
  assert.deepEqual(refs[1],{file:'y',line:2,sameTextAs:'x'});
  assert.equal(refs[2].text,text+'!');
  const cut=text+'…请用 read 分段读取后续内容';
  assert.deepEqual(compactFiles({a:text,b:text,c:cut,d:cut},['a','b','c','d'],stats),
    {a:text,b:{sameTextAs:'a'},c:cut,d:cut});
  const state={project:{source:{'a.js':text+'\n'+'x'.repeat(17500)+'\n'+text},references:[]},
    policy:{budgets:{maxCalls:4}},workspaces:{work:{turns:1,reply:{path:'a.js',text,line:1}}},nodeStates:{work:{}},plan,invocations:[]};
  assert.ok(!toolPrompt(state,node,stats).includes(text));
  assert.ok(stats.saved>600);
  state.workspaces.work.reply.line=3;
  assert.ok(toolPrompt(state,node,stats).includes(text));
  state.project.source['a.js']='z'.repeat(12000);
  assert.equal(visibleFiles(state,node)['a.js'],state.project.source['a.js']);
});
