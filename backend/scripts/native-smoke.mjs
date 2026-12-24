// Explicit live check. Uses the local Codex or Agy subscription and a disposable project.
import './verification-temp.mjs';
import {readFile,writeFile,mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {authorizeNative,runNativeStep} from '../src/orchestration/native.mjs';
import {createCatTeam} from '../src/orchestration/catAgents.mjs';
import {codexAgent} from '../src/orchestration/codexAgent.mjs';

if(process.argv[2]!=='--live')throw Error('Explicit --live required');
const dir=await mkdtemp(path.join(tmpdir(),'neko-smoke-'));
const home=path.join(dir,'home'),workspacePath=path.join(dir,'original');
await mkdir(workspacePath);
const cat=process.argv[3]==='--cat';
const file=cat?'index.html':'answer.js';
const original=path.join(workspacePath,file);
const before=cat?'<p>1</p>':'module.exports=1;';
await writeFile(original,before);
if(!cat)await writeFile(path.join(workspacePath,'test.js'),"require('node:assert/strict').equal(require('./answer'),42);");
const task={id:'smoke',workspacePath,orchestration:{project:{},invocations:[],outputs:{}}};
const s=task.orchestration;
s.project.nativeBase=await authorizeNative(home,task,{baseline:{}},{});
const node={id:'step',dependsOn:[],writeScope:[file]};
if(cat)s.project.suite={cases:[{kind:'browser'}]};
const agent=cat?createCatTeam().members.find(a=>a.agentId==='neko:gemini-4-neon-medium'):codexAgent({effort:'low'});
for(const prompt of cat?['仅修改 index.html，把段落数字 1 改为 42。不要运行命令或访问其他文件。完成只回复 OK。','保留上轮编辑，不修改文件，不运行命令，回复上轮修改后的数字即可。']:['Only in this workspace run node test.js, diagnose the failing assertion, fix answer.js only, rerun node test.js and report briefly. Do not use network or git.',
  'Same workspace. No edits. Run node test.js once more, then reply with its exit code.']){
  const call={id:String(s.invocations.length),agentId:agent.agentId,modelId:agent.modelId,connection:{...agent.connection}};
  const result=await runNativeStep({home,task,node,agent,call,record(session,event){
    call.native={...session};console.log(event.kind,event.status);
  },request:{prompt,images:[],signal:AbortSignal.timeout(150000),bindAccount(){return true;},onRequestId(){}}});
  console.log(result.status,result.reason,result.usage);
  assert.equal(result.status,'succeeded');
  assert.match(result.nativeFiles[file],/42/);
  if(cat)assert.ok(result.usage?.input>=0);
  s.invocations.push(call);
}
assert.ok(s.invocations[1].native.resumed);
assert.equal(s.invocations[0].native.threadId,s.invocations[1].native.threadId);
assert.equal(await readFile(original,'utf8'),before);
await rm(dir,{recursive:true,force:true});
