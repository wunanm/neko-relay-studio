import {tcpPort} from '../../backend/src/tcpPort.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {memberCenter} from '../memberCenter.mjs';
import {createCatTeam} from '../../backend/src/orchestration/catAgents.mjs';

test('Antigravity shares one connection check without losing per-tier availability or other providers',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'neko-connection-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let refreshes=0,offline=false;
  const cats=createCatTeam({
    detect:async()=>({neko:true}),
    models:async()=>{
      if(offline)throw Error('offline');
      return [{id:'neko:gemini-4-carbon-medium'}];
    },
    quota:async()=>({text:'Gemini Models\tWeekly\t56%\nGemini Models\tFive Hour\t84%'})
  });
  const hub=memberCenter(dir,{isEncryptionAvailable:()=>false});
  hub.bind({list:()=>[...cats.members,{agentId:'other',providerId:'local'}],apply:()=>{},
    refreshCats:async force=>{assert.equal(force,true);refreshes++;await cats.refresh(force)}});
  const id='neko:gemini-4-carbon-medium';
  const invoke=async (data)=>{
    const snapshot=await hub.invoke({id,...data});
    assert.ok(snapshot&&'members' in snapshot);
    return snapshot.members;
  };
  const checked=await invoke({action:'test'});
  assert.equal(refreshes,1);
  assert.equal(checked.find(m=>m.id===id).remaining,56);
  assert.equal(checked.filter(m=>m.status==='available').length,1);
  assert.equal(checked.filter(m=>m.reason==='NEKO_MODEL_UNAVAILABLE').length,cats.members.length-1);
  offline=true;
  assert.ok((await invoke({action:'test'})).filter(m=>m.provider==='antigravity').every(m=>m.status==='unavailable'));
  offline=false;
  assert.equal((await invoke({action:'test'})).find(m=>m.id===id).status,'available');
  await invoke({action:'toggle',id:'other',enabled:false});
  assert.ok((await invoke({action:'toggle',enabled:false,allTiers:true})).every(m=>!m.enabled));
  assert.deepEqual((await invoke({action:'toggle',enabled:true})).filter(m=>m.enabled).map(m=>m.id),[id]);
  const all=await invoke({action:'toggle',enabled:true,allTiers:true});
  assert.deepEqual(all.filter(m=>!m.enabled).map(m=>m.id),['other']);
});

test('接入中心只验证模型目录，授权与任务绑定，更换地址后旧成员不能继续调用', async t=>{
  const folder=await mkdtemp(path.join(tmpdir(),'neko-members-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  // Exercise vault round-tripping without requiring an Electron app or an account.
  const vault={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  const token='test-credential';
  let completions=0;
  const server=createServer(async(req,res)=>{
    if(req.headers.authorization!=='Bearer '+token)return res.writeHead(401).end();
    res.setHeader('content-type','application/json');
    if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:'fixture'}]}));
    for await (const chunk of req) void chunk;
    completions++;
    res.end(JSON.stringify({choices:[{message:{content:'ok'}}]}));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  let members=[];
  function load(){
    const center=memberCenter(folder,vault);
    center.bind({list:()=>members,apply:({custom})=>{members=custom}});
    return center;
  }
  const first=load();
  const base='http://127.0.0.1:'+tcpPort(server)+'/v1';
  const input={action:'save',name:'测试',model:'fixture',base,key:token};
  const view=await first.invoke(input);
  assert.ok(view && 'members' in view);
  assert.ok(!JSON.stringify(view).includes(token));
  assert.ok(!(await readFile(first.file,'utf8')).includes(token));
  const second=load();
  const id=view.members[0].id;
  const tested=await second.invoke({action:'test',id});
  assert.ok(tested && 'members' in tested);
  assert.equal(tested.members[0].status,'available');
  assert.equal(completions,0);
  const task={singleAgent:id,command:'test',idempotencyKey:'once'};
  await second.invoke({action:'permit',task});
  assert.equal(second.consume({...task,command:'other'}),false);
  assert.equal(second.consume(task),true);
  assert.equal(second.consume(task),false);
  const old=members[0];
  const request={prompt:'test',signal:new AbortController().signal};
  assert.equal((await old.run(request)).summary,'ok');
  await assert.rejects(second.invoke({...input,id,base:base+'/next',key:''}),/重新输入/);
  await second.invoke({...input,id,base:base+'/next'});
  assert.notEqual(members[0].agentId,id);
  assert.equal((await old.run(request)).status,'not_started');
  assert.equal(completions,1);
});

test('自定义 API 只在扩展授权且请求允许时附带对话卡片，节能与普通自动问答保持原提示',async t=>{
  const folder=await mkdtemp(path.join(tmpdir(),'neko-chat-'));
  t.after(()=>rm(folder,{recursive:true,force:true,maxRetries:3}));
  const received=[];
  const server=createServer(async(req,res)=>{
    let data='';
    for await(const chunk of req)data+=chunk;
    const body=JSON.parse(data);
    received.push(body);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:'已收到'},finish_reason:'stop'}],
      usage:{prompt_tokens:31,completion_tokens:8,prompt_tokens_details:{cached_tokens:5}}}));
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const api=memberCenter(folder,{isEncryptionAvailable:()=>false});
  let entries=[];
  api.bind({list:()=>entries,apply:({custom})=>{entries=custom}});
  const base='http://127.0.0.1:'+tcpPort(server)+'/v1';
  const saved=await api.invoke({action:'save',name:'本地测试',model:'fixture',base,key:''});
  assert.ok(saved && 'members' in saved);
  const {members:[{id}]}=saved;
  for(const [cardMode,cards,authorized,enabled,message='对比两种方案'] of /** @type {const} */ ([
    ['smart',true,false,false],['rich',false,true,false],['off',true,true,false],['auto',true,true,false,'你好'],
    ['auto',true,true,true],['smart',true,true,true],['rich',true,true,true],['rich',true,false,false]])){
    const request='r-'+received.length,prompt=JSON.stringify({message});
    const call=await api.invoke({action:'chat',id,request,prompt,cardMode,cards},authorized);
    assert.ok(call && 'text' in call);
    assert.equal(!!call.cards,enabled);
    assert.equal(call.text,'已收到');
    assert.equal(call.usage.input,31);assert.equal(call.usage.output,8);
    const sent=received.at(-1);
    assert.equal(sent.model,'fixture');assert.equal(sent.messages.length,1);
    const content=sent.messages[0].content;
    assert.equal(content.includes('<neko-openui>'),enabled);
    if(!enabled)assert.equal(content,prompt);
    else{
      assert.ok(content.endsWith(prompt));
      assert.ok(Buffer.byteLength(content)-Buffer.byteLength(prompt)<=(cardMode==='rich'?2200:1200));
    }
  }
  assert.equal(received.length,8);
  await assert.rejects(api.invoke({action:'chat',id,request:'too-long',cards:true,cardMode:'rich',
    prompt:JSON.stringify({message:'对比'+('x'.repeat(99950))})},true),/超出上下文/);
  assert.equal(received.length,8);
});
