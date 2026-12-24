// Exercise a freshly installed build on its own OS. No credentials, CLI, or live models.
import { createServer } from 'node:http';
import {pathToFileURL} from 'node:url';
import {TLSSocket} from 'node:tls';
import {get as secureGet} from 'node:https';
import {X509Certificate} from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, realpath, mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import assert from 'node:assert/strict';

if (!process.argv[2]) throw Error('请提供待验证的已安装程序路径');
const exe=path.resolve(process.argv[2]);
const packagedApp=path.resolve(path.dirname(exe),process.platform==='darwin'?'../Resources/app':'resources/app');
await stat(exe);
const installedVersion=JSON.parse(await readFile(path.join(packagedApp,'package.json'),'utf8')).version;

// Verify the actual staged dependency tree, certificate and static phone payload.
async function verifyPhone(){
  const app=packagedApp;
  const load=rel=>import(pathToFileURL(path.join(app,rel)).href);
  const {phoneTls}=await load('desktop/phoneTls.mjs');
  const {remoteGate}=await load('backend/src/orchestration/remoteGate.mjs');
  const address='127.0.0.1';
  let ca;
  const gateway=remoteGate({addresses:()=>[{address}],describe:()=>({title:'验收'}),members:()=>[],
    tls:async ip=>{const result=await phoneTls(ip);ca=result.cert;return result}});
  try{
    const {url}=await gateway.desktop({action:'start',address,hours:1,task:'check'});
    // This per-session certificate is a leaf, not a CA. Electron's Node
    // runtime needs an explicit trust anchor for the single pinned leaf.
    const pinned=new X509Certificate(ca);
    assert.ok(pinned.checkIP(address));
    const files=['/','/phone.css','/phone.js'];
    if(installedVersion!=='3.0.1')files.push('/phone.sw.js','/phone.webmanifest','/phone.svg');
    for(const file of files){
      const expected=await readFile(path.join(app,'backend/src/orchestration',file==='/'?'phone.html':file.slice(1)));
      const result=await new Promise((resolve,reject)=>secureGet(url+file,{ca,allowPartialTrustChain:true},res=>{
        const exact=res.socket instanceof TLSSocket&&res.socket.authorized&&res.socket.getPeerCertificate().fingerprint256===pinned.fingerprint256;
        const data=[];res.on('data',chunk=>data.push(chunk));
        res.on('error',reject);
        res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(data),exact}));
      }).on('error',reject));
      assert.ok(result.exact&&result.status===200&&result.body.length>0&&expected.equals(result.body),file);
    }
    console.log('PASS packaged phone HTTPS and UI, exact certificate and',files.length,'static files');
  }finally{gateway.close()}
}
await verifyPhone();
if(installedVersion!=='3.0.1'){
  const {isolatedTests}=await import(pathToFileURL(path.join(packagedApp,'backend/src/orchestration/isolatedJs.mjs')).href);
  const result=await isolatedTests({'test.ts':'export async function twice(v:number){return [2*v,typeof process,typeof fetch]}'},
    {source:'packaged-wasm',cases:[{id:'packaged',kind:'call',file:'test.ts',input:['twice',3],expected:[6,'undefined','undefined']}]});
  assert.equal(result.status,'passed',JSON.stringify(result));
  console.log('PASS packaged TypeScript, QuickJS WASM and isolated globals');
}
const build=path.resolve(import.meta.dirname,'../build');
await mkdir(build,{recursive:true});
const resume=process.argv[3]==='--resume';
const root=resume?await realpath(process.argv[4]):await mkdtemp(path.join(build,'installed-'));
if(resume){
  assert.equal(path.dirname(root),await realpath(build));
  assert.match(path.basename(root),/^installed-[a-z0-9]{6}$/i);
}
let profile=path.join(root,'profile');
const workspacePath=path.join(root,'验收项目');
if(!resume)await mkdir(workspacePath);
console.log('Isolated run:',root);

const draft={deliverable:'project',strategy:'team',taskType:'feature_development',difficulty:'low',
  why:'由一位成员同时交付计数逻辑与页面',acceptance:['负数归零','按钮点击后显示 1，手机无溢出'],
  steps:[{slot:1,duty:'developer',after:[],goal:'实现计数函数与响应式页面',files:['count.mjs','index.html']}],
  cases:[
    {criterion:1,title:'负数归零',kind:'call',file:'count.mjs',input:'["clamp",-1]',expected:'0'},
    {criterion:2,title:'点击计数',kind:'browser',file:'index.html',
      input:'[["click","#add"]]',expected:'[["text","#count","1"]]'}
  ]};
const page = width => `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>计数</title>
<style>*{box-sizing:border-box}body{margin:0;background:#141122;color:white}main{width:${width};padding:20px}button{padding:16px;background:#dcc4ff;color:#1a1122}</style></head>
<body><main><h1>计数</h1><button id="add" onclick="document.getElementById('count').textContent='1'">增加</button> <output id="count">0</output></main></body></html>`;
const block = (name,body) => '<<<FILE: '+name+'>>>\n'+body+'\n<<<END_FILE>>>';
let calls=0;
const provider=createServer(async(req,res)=>{
  if(req.url!=='/v1/chat/completions') return res.writeHead(404).end();
  let input='';
  for await (const chunk of req) input+=chunk;
  const body=JSON.parse(input);
  if(body.model!=='neko-install-check') return res.writeHead(400).end();
  calls++;
  const content=calls===1 ? JSON.stringify(draft) :
    block('count.mjs','export const clamp=n=>Math.max(n,0);')+'\n'+block('index.html',page(calls===2?'755px':'100%'));
  res.writeHead(200,{'Content-Type':'application/json'});
  res.end(JSON.stringify({choices:[{message:{content},finish_reason:'stop'}],usage:{prompt_tokens:143,completion_tokens:44}}));
});
provider.listen(0,'127.0.0.1');
await once(provider,'listening');
// On cold restart emulate an older development server still using the default port.
const oldServer=createServer((req,res)=>res.writeHead(200,{'Content-Type':'application/json'})
  .end(JSON.stringify({service:'neko-gpt-relay-backend',revision:'team-relay-16'})));
let child, base, exit, sessionKey;
async function start() {
  base='';
  const env={...process.env,NEKO_HOME:profile,NEKO_VERIFY_WINDOW:'hidden',NEKO_CODEX_ENABLED:'0',NEKO_BAILIAN_ENABLED:'0',NEKO_AGY_ENABLED:'0',
    NEKO_SIMULATION:'1',NEKO_LOCAL_MODEL:'neko-install-check',NEKO_LOCAL_PORT:String(/** @type {import('node:net').AddressInfo} */ (provider.address()).port),
    APPDATA:path.join(root,'AppData','Roaming'), LOCALAPPDATA:path.join(root,'AppData','Local'), USERPROFILE:root};
  for (const key of Object.keys(env)) if (/API_KEY|TOKEN|PASSWORD|ELECTRON_RUN_AS_NODE/i.test(key)) delete env[key];
  sessionKey=crypto.getRandomValues(new Uint8Array(32));
  sessionKey=Buffer.from(sessionKey).toString('hex');
  Object.assign(env,{NEKO_TEST_SESSION:sessionKey});
  for (const dir of [env.APPDATA,env.LOCALAPPDATA,profile]) await mkdir(dir,{recursive:true});
  child=spawn(exe,['--user-data-dir='+profile,'--enable-logging=file','--log-file='+path.join(root,'chromium.log')],{env,cwd:path.dirname(exe),windowsHide:true,stdio:['ignore','pipe','pipe']});
  console.log('Launched process',child.pid);
  exit=once(child,'exit');
  const started=Date.now();
  let output='';
  for(const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{
    output=(output+chunk).slice(-5000);
    if (/error|failed|exception|fatal/i.test(String(chunk))) console.log(String(chunk).slice(0,450));
    base ||= output.match(/\[neko\] ready (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  });
  while(!base && child.exitCode==null && Date.now()-started<120000) await delay(100);
  assert.ok(base,'Startup failed '+child.exitCode+' '+output.slice(-900));
  const health=await request('health');
  assert.equal(health.revision,'team-relay-36');
  const page=await (await fetch(base+'/')).text();
  assert.match(page,/id="root"/);
  const bundle=page.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(bundle && (await fetch(base+bundle)).ok);
  assert.ok((await request('orchestration/registry/cached')).agents.some(a=>a.agentId==='local-text'));
  console.log('Installed UI and API ready:',health.revision,base);
}
async function stopTestProcess() {
  if (!child || child.exitCode!=null || child.signalCode!=null) return;
  // Simulate losing the process after delivery. The child owns an isolated profile.
  // Waiting for exit before relaunch ensures this is an actual cold restart.
  child.kill();
  await exit;
}
async function request(route,body) {
  const r=await fetch(base+'/api/'+route,{headers:{'X-Neko-Session':sessionKey,'Content-Type':'application/json'},...(body&&{method:'POST',body:JSON.stringify(body)})});
  const data=await r.json();
  assert.ok(r.ok,route+' '+r.status+' '+(data.code??data.error));
  return data;
}
async function until(route,target) {
  const start=Date.now();
  let s;
  do {
    await delay(125);
    const {task}=await request(route);
    s=task.orchestration;
    if(s.status===target)return task;
    // Automatic delivery still passes through the approval state before its commit.
    if (s.status==='awaiting_merge_approval' && !s.policy.automation?.autoDeliver) break;
  }while(!['failed','blocked','needs_revision'].includes(s.status)&&Date.now()-start<105000);
  throw Error(JSON.stringify({expected:target,status:s.status,reason:s.failureReason??s.blockedReason,repair:s.planning?.repair,
    test:s.testResult?.detail,feedback:s.repairs?.at(-1)?.feedback,invocations:s.invocations.map(c=>[c.status,c.reason])}).slice(0,1200));
}
async function fresh(){
  await start();
  assert.equal((await request('tasks')).tasks.length,0);
  assert.equal((await request('orchestration/tasks')).tasks.length,0);
  const memoryPath='orchestration/memory';
  const {notes:[note],version}=await request(memoryPath,{workspacePath,action:'save',version:0,text:'适配窄屏，按钮可聚焦'});
  const neural=Number(installedVersion.split('.')[0])>=4;
  async function verifySemantic(reused){
    const data=await request(memoryPath+'/search',{workspacePath,version,query:note.text});
    assert.equal(data.status,'ready',JSON.stringify(data));
    assert.equal(data.matches[0]?.id,note.id);
    assert.ok(data.matches[0].similarity>.99);
    assert.equal(data.reused,reused);
    console.log('PASS packaged local embedding, reused',data.reused);
  }
  if(neural)await verifySemantic(0);
  const {task}=await request('orchestration/tasks',{memory:{version,ids:[note.id]},title:'安装版验收',workspacePath,command:draft.acceptance.join('，'),
    idempotencyKey:'new',mode:'smart',selection:{candidates:['local-text']},team:{mode:'auto',size:1,parallelism:1},
    planning:{engineering:true,proposeFiles:true,generateTests:true},
    automation:{maxReworks:1,autoDeliver:true}});
  const route='orchestration/tasks/'+task.id;
  const ready=await until(route,'awaiting_approval');
  assert.equal(ready.orchestration.project.suite.complete,true);
  await request(route+'/approval',{idempotencyKey:'approve',gate:'plan',decision:'approve',planVersion:1,
    planHash:ready.orchestration.planHash,expectedUpdatedAt:ready.updatedAt});
  const done=await until(route,'completed');
  const s=done.orchestration;
  const reports=s.evidence.filter(e=>e.gateId==='browser_test');
  assert.deepEqual(reports.map(r=>[r.status,r.validity]),[['failed','superseded'],['passed','valid']]);
  assert.equal(s.buildResult?.status,'passed');
  assert.ok(s.buildResult.outputs[0].bytes>0);
  assert.equal(s.evidence.filter(e=>e.gateId==='build').length,2);
  console.log('PASS integrated build and rebuild',s.buildResult.compiler);
  assert.equal(s.repairs.length,1);
  assert.match(s.repairs[0].feedback,/手机/);
  assert.equal(calls,3);
  assert.equal((await readFile(path.join(workspacePath,'index.html'),'utf8')).trim(),page('100%'));
  assert.equal((await readFile(path.join(workspacePath,'count.mjs'),'utf8')).trim(),'export const clamp=n=>Math.max(n,0);');
  console.log('Desktop and mobile browser evidence:',reports.map(r=>[r.status,r.screenshots.length]),'calls:',calls);
  await stopTestProcess();
  // Restore a real WAL snapshot into an empty profile and let the installed app commit the switch.
  const runtime=packagedApp;
  const {profileStore}=await import(pathToFileURL(path.join(runtime,'desktop/profileStore.mjs')).href);
  const previous=profile;
  profile=path.join(root,'migrated');
  const target=profileStore(profile,installedVersion);
  const imported=await target.importData(previous);
  assert.equal(imported.tasks,1);
  assert.equal(imported.memory,1);
  await target.swap(imported.id);
  if (base==='http://127.0.0.1:3456') {
    oldServer.listen(3456,'127.0.0.1');
    await once(oldServer,'listening').catch(err=>{ if(err.code!=='EADDRINUSE') throw err; });
  }
  await start();
  if (oldServer.listening) assert.notEqual(base,'http://127.0.0.1:3456');
  const restored=(await request(route)).task.orchestration;
  assert.equal(restored.status,'completed');
  assert.deepEqual(restored.memory.notes,[note]);
  assert.deepEqual((await request(memoryPath,{workspacePath,action:'list'})).notes,[note]);
  if(neural){
    await verifySemantic(1);
    const stats=(await request('orchestration/experience')).networks;
    assert.ok(stats.some(row=>row.origin==='simulation'&&row.tasks===1&&row.status==='collecting'));
    console.log('PASS packaged network samples after migration');
  }
  await assert.rejects(stat(path.join(target.root,'switch.json')),{code:'ENOENT'});
  console.log('PASS installed data migration, memory and task snapshot after restart');
  assert.equal((await request(route+'/ledger')).ledger.length,3);
  for(const report of reports){
    assert.equal(report.screenshots.length,2);
    for(const shot of report.screenshots) assert.match((await request(route+'/screenshots/'+shot.imageId)).image,/^data:image\/jpeg;base64,\/9j/);
  }
  const profileData=(await request('orchestration/experience')).profiles.find(p=>p.role==='developer');
  assert.equal(profileData.origin,'simulation');
  const comparison=await request(route+'/comparison');
  assert.equal(comparison.current.origin,'simulation');
  assert.equal(comparison.current.reworks,1);
  assert.equal(comparison.current.first,false);
  assert.equal(comparison.current.interventions,1);
  assert.equal(comparison.baseline.count,0);
  console.log('PASS isolated simulation, cost and intervention report');
  assert.equal(profileData.tasks,1);
  assert.equal(profileData.first,0);
  assert.equal(profileData.assisted,1);
  assert.equal(profileData.failed,1);
  assert.equal(calls,3);
  console.log('PASS restart, four screenshots, ledger, one failed and one repaired attempt, no replay');
}
async function reopen(){
  const {auditProfile}=await import('./audit-profile.mjs');
  profile=path.join(root,'migrated');
  const expected=JSON.parse(await readFile(path.join(root,'verified.json'),'utf8'));
  await start();
  const tasks=(await request('orchestration/tasks')).tasks;
  assert.equal(tasks.length,1);
  const route='orchestration/tasks/'+tasks[0].id;
  const s=(await request(route)).task.orchestration;
  assert.equal(s.status,'completed');
  assert.equal((await request(route+'/ledger')).ledger.length,3);
  assert.equal(s.memory.notes[0].text,'适配窄屏，按钮可聚焦');
  const reports=s.evidence.filter(e=>e.gateId==='browser_test');
  assert.equal(reports.length,2);
  for(const report of reports){
    assert.equal(report.screenshots.length,2);
    for(const shot of report.screenshots)assert.match((await request(route+'/screenshots/'+shot.imageId)).image,/^data:image\/jpeg;base64,/);
  }
  await stopTestProcess();
  assert.deepEqual(auditProfile(profile),expected);
  assert.equal(calls,0);
  assert.equal((await readFile(path.join(workspacePath,'count.mjs'),'utf8')).trim(),'export const clamp=n=>Math.max(n,0);');
  console.log('PASS unchanged task, approval, ledger, memory, files and screenshots without replay',expected.hash);
}
try{
  if(resume)await reopen();
  else{
    await fresh();
    await stopTestProcess();
    const {auditProfile}=await import('./audit-profile.mjs');
    await writeFile(path.join(root,'verified.json'),JSON.stringify(auditProfile(profile)),{flag:'wx'});
  }
}finally{
  if (oldServer.listening) oldServer.close();
  provider.close();
  await stopTestProcess();
}
