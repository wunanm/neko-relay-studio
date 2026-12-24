import {tcpPort} from './tcpPort.mjs';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {rankSources} from './rankSources.mjs';
const paths=Object.freeze(['a.ts','README.md','项目/订单.ts','a.ts','main.js','package.json','b.ts']);
assert.deepEqual(rankSources(paths,''),['README.md','main.js','package.json','a.ts','项目/订单.ts','b.ts']);
assert.deepEqual(rankSources(paths,'请看项目\\订单.ts',1.8),['项目/订单.ts']);
assert.equal(rankSources(paths,'',null).length,6);
assert.deepEqual(rankSources(paths,'',-3),[]);
assert.equal(rankSources(Array.from({length:110},(_,i)=>String(i)),'',101).length,100);
const workspace=await mkdtemp(path.join(os.tmpdir(),'neko-lib-'));
process.env.NEKO_LIBRARY=path.join(workspace,'lib');
const {createRelayServer}=await import('./server.mjs');
const dataFile=path.join(workspace,'tasks.json');
const task={id:'t1',command:'test',title:'test',stage:'APPROVED',timeline:[],artifacts:[],reviewChecklist:[],workspacePath:workspace};
await writeFile(dataFile,JSON.stringify([task]));
let calls=0;
const server=await createRelayServer({projectRoot:workspace,dataFile,port:0,executeModel:async req=>{
  assert.match(req.handoffPrompt,/BLUE35/);calls++;
  return {rawResponse:'ok',usage:{input:9,output:3}};
}});
try{
  async function post(route,body,status=200,binary=false){
    const r=await fetch('http://127.0.0.1:'+tcpPort(server)+'/api/'+route,{method:'POST',
      headers:{'Content-Type':binary?'application/octet-stream':'application/json'},body:binary?body:JSON.stringify(body)});
    const v=await r.json();assert.equal(r.status,status,JSON.stringify(v).slice(0,240));return v;
  }
  const upload=(name,bytes,status=201,extra={})=>post('library?options='+encodeURIComponent(JSON.stringify({workspace,name,...extra})),bytes,status,true);
  const {id}=await upload('测试.md','a'.repeat(150000)+' BLUE35');
  const manage=(op,fields={},status)=>post('library',{id,workspace,taskId:'t1',op,models:[],...fields},status);
  const model='gpt-6.3-astra';
  const send=status=>post('tasks/t1/chat',{message:'BLUE35',model,libraryIds:[id]},status);
  await manage('inspect',{workspace:path.join(workspace,'other')},404);
  await manage('update',{scope:'local'});await send(403);
  await manage('update',{scope:'project',models:['dsh']});await send(403);
  await manage('update',{scope:'session',taskId:'t2'});await send(403);
  assert.equal((await manage('list')).length,0);
  await manage('inspect',{},403);await manage('delete',{},403);
  await manage('update',{taskId:'t2',scope:'project'});
  await send(200);assert.equal(calls,1);
  const [row]=await manage('list');
  assert.equal(row.uses[0].usage.input,9);assert.ok(row.uses[0].bytes<=131072);
  await manage('delete');await send(404);
  await upload('proj','[["../bad.js",3]]\nabc',422,{folder:true});
  const folder=await upload('proj','[["src/test.js",3],[".env",4]]\nabc1234',201,{folder:true});
  assert.deepEqual((await manage('inspect',{id:folder.id})).names,['src/test.js']);
  for(const name of process.argv.slice(2)){
    const r=await upload(path.basename(name),await readFile(name),(name.includes('bad.zip')||path.basename(name)==='a.wav')?422:201,{ocr:true,visual:true,scene:true});
    console.log(path.basename(name),r.entries,r.pics?.length,(r.id?(await manage('inspect',{id:r.id})).text:r.error)?.slice(0,120));
  }
  console.log('PASS library HTTP, scopes, usage, ranking, folder and isolation');
}finally{server.close();await rm(workspace,{recursive:true,force:true});}

