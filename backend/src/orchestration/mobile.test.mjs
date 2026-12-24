import {tcpPort} from '../tcpPort.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createRelayServer} from '../server.mjs';
import {phoneTls} from '../../../desktop/phoneTls.mjs';
import {tasks,waitFor} from './fixture.mjs';

const address='127.0.0.1';
async function setup(t){
  const workspacePath=await mkdtemp(path.join(os.tmpdir(),'neko-phone-'));
  let now=Date.now(),ca;
  const phone={now:()=>now,addresses:()=>[{address,name:'test'}],tls:async ip=>{
    const pair=await phoneTls(ip);ca=pair.cert;return pair;
  }};
  const server=await createRelayServer({port:0,env:{},dataFile:path.join(workspacePath,'tasks.json'),seedDemo:false,
    orchestration:{phone,localAgents:[{agentId:'one',modelId:'local',capabilities:{tags:['text']},health:{status:'available'},
      run:async()=>({status:'succeeded',summary:'<<<FILE: home.mjs>>>\nexport default 2;\n<<<END_FILE>>>',usage:{input:15,cached:9,output:6}})}]}});
  t.after(async()=>{await server.shutdown();await rm(workspacePath,{recursive:true,force:true})});
  const desk=server.desktopPhone;
  assert.equal((await desk({action:'status'})).url,undefined);
  async function request(route,body){
    const r=await fetch('http://127.0.0.1:'+tcpPort(server)+'/api/'+route,
      body&&{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.ok(r.ok);return r.json();
  }
  const file=path.join(workspacePath,'home.mjs');
  await writeFile(file,'export default 1;');
  const {task}=await request(tasks,{workspacePath,idempotencyKey:'a',command:'修改首页',title:'首页',mode:'custom',
    project:{strategy:'single',files:['home.mjs'],members:['one']}});
  const link=await desk({action:'start',address,hours:1,task:task.id});
  const post=(url,data={},status=200,auth={})=>new Promise((resolve,reject)=>{
    const req=https.request(link.url+url,{ca,agent:false,method:'POST',headers:{Origin:link.url,'Content-Type':'application/json',...auth}},res=>{
      let str='';res.on('data',c=>str+=c);res.on('end',()=>{
        try{
          assert.equal(res.statusCode,status,url+' '+str.slice(0,120));
          const cookie=res.headers['set-cookie']?.[0];
          resolve({...JSON.parse(str),cookie});
        }catch(e){reject(e)}
      });
    });
    req.on('error',reject);req.end(JSON.stringify(data));
  });
  async function pair(rights,code=link.code){
    const {check,proof,cookie}=await post('/pair',{code});
    assert.match(cookie,/Secure; HttpOnly; SameSite=Strict/);
    const send=(url,data,status)=>post(url,data,status,{Cookie:cookie.split(';')[0],'X-Neko-Device':proof});
    const pending=await send('/sync');
    assert.equal(pending.check,check);assert.equal(pending.task,undefined);
    await post('/sync',{},401,{Cookie:cookie.split(';')[0]});
    const {id}=(await desk({action:'status'})).devices.find(d=>d.check===check);
    await desk({action:'allow',id,check,...rights});
    return {send,id};
  }
  return {link,desk,task,post,pair,file,workspacePath,request,advance:n=>now+=n};
}

test('默认关闭，单次配对、来源、只读、过期及撤销隔离',async t=>{
  const {link,desk,post,task,pair,advance}=await setup(t);
  await post('/pair',{code:link.code},403,{Origin:'https://invalid.test'});
  await post('/api/terminal',{},404);
  const {send,id}=await pair({});
  await post('/pair',{code:link.code},410);
  const view=await send('/sync');
  assert.equal(view.task.id,task.id);
  assert.doesNotMatch(JSON.stringify(view),/workspacePath|credential|connectionId|accountKey/);
  await send('/request',{command:'test',nonce:randomUUID()},403);
  await send('/approve',{id:task.id,nonce:randomUUID()},403);
  await desk({action:'revoke',id});await send('/sync',{},401);
  const next=await desk({action:'renew'});
  advance(181000);await post('/pair',{code:next.code},410);
  await desk({action:'renew'});
  for(let i=0;i<5;i++)await post('/pair',{code:'000000'},i===4?429:403);
  await assert.rejects(desk({action:'renew'}),/冷却/);
  advance(61000);
  const again=await desk({action:'renew'});
  await pair({},again.code);
  advance(3600000);
  assert.equal((await desk({action:'status'})).url,undefined);
});

test('新需求锁定工作区与成员，审批锁定任务及版本，文件交付单独授权',async t=>{
  const {desk,task,request,file,pair,workspacePath}=await setup(t);
  const {send}=await pair({approve:true,member:'one'});
  const input={nonce:randomUUID(),command:'说明改动',workspacePath:'C:/',mode:'smart',singleAgent:'other',approvalPolicy:{plan:'auto'}};
  const {id}=await send('/request',input);
  assert.equal((await send('/request',input)).id,id);
  const created=(await request(tasks+'/'+id)).task;
  assert.equal(created.workspacePath,workspacePath);
  assert.equal(created.orchestration.status,'awaiting_approval');
  assert.deepEqual(created.orchestration.selection.candidates,['one']);
  const approve=(task,gate='plan')=>({nonce:randomUUID(),gate,decision:'approve',id:task.id,updatedAt:task.updatedAt,
    version:task.orchestration.planVersion,digest:gate==='plan'?task.orchestration.planHash:task.orchestration.subjectHash});
  await send('/approve',{...approve(task),updatedAt:'old'},409);
  await send('/approve',{...approve(task),id:'unshared'},403);
  await send('/approve',{...approve(task),version:99},409);
  await send('/approve',{...approve(task),digest:'old'},409);
  await send('/approve',approve(task));
  const result=await waitFor(request,tasks+'/'+task.id,'awaiting_merge_approval');
  const view=(await send('/sync')).task;
  assert.equal(view.files[0].before,'export default 1;');
  assert.equal(view.usage[2],9);
  await send('/approve',approve(result,'merge'),403);
  assert.equal(await readFile(file,'utf8'),'export default 1;');
  const writer=await pair({approve:true,write:true},(await desk({action:'renew'})).code);
  await writer.send('/approve',approve(created),403);
  await writer.send('/approve',{...approve(result,'merge'),digest:task.orchestration.planHash},409);
  assert.equal(view.gate.digest,result.orchestration.subjectHash);
  await writer.send('/approve',approve(result,'merge'));
  assert.match(await readFile(file,'utf8'),/export default 2/);
  assert.equal((await send('/sync')).task.status,'completed');
  await send('/approve',{...approve(created),decision:'reject'});
  const rejected=await request(tasks+'/'+id);
  assert.match(rejected.task.orchestration.approvals.at(-1).approvedBy,/^phone:/);
  await desk({action:'stop'});
  await assert.rejects(send('/sync'));
});
