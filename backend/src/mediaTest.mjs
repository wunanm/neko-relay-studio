import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, writeFile, mkdir, rm, symlink } from 'node:fs/promises';
import { createRelayServer } from './server.mjs';
import { saveImage, decodeImage, references, imagePaths } from './media.mjs';
const root = await mkdtemp(path.join(os.tmpdir(),'neko-media-'));
const ws = path.join(root,'sample');
const task={id:'t1',command:'test',title:'test',stage:'APPROVED',timeline:[],artifacts:[],
  reviewChecklist:[],workspacePath:ws};
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const dataFile=path.join(root,'tasks.json');
let server;
try {
  await mkdir(ws);
  await writeFile(dataFile,JSON.stringify([task]));
  await writeFile(path.join(ws,'页面.ts'),'内容'.repeat(10000));
  const excerpt=await references(task,['页面.ts','页面.ts']);
  assert.ok(Buffer.byteLength(excerpt)<=32768 && excerpt.includes('仅展示开头'));
  await assert.rejects(references(task,['../x']));
  await assert.rejects(references(task,['.env']));
  assert.throws(()=>decodeImage('eA=='));
  assert.throws(()=>decodeImage('a'.repeat(12*1024*1024)));
  await mkdir(path.join(ws,'.relay'));
  await symlink(root,path.join(ws,'.relay','attachments'),'junction');
  await assert.rejects(saveImage(task,decodeImage(png)),/符号链接|联接/);
  await rm(path.join(ws,'.relay','attachments'),{recursive:true});
  server=await createRelayServer({port:0,projectRoot:root,dataFile,executeModel:async req=>{
    assert.equal(req.images.length,1);
    assert.ok(req.images[0].startsWith(path.join(ws,'.relay','attachments')));
    assert.match(req.handoffPrompt,/页面.ts/);
    return {rawResponse:'ok'};
  }});
  async function post(route,body,status=200) {
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{method:'POST',
      headers:{'content-type':'application/json'}, body:JSON.stringify(body)});
    const v=await r.json();
    assert.equal(r.status,status,JSON.stringify(v).slice(0,200));
    return v;
  }
  const {id}=await post('tasks/t1/attachments',{data:png},201);
  assert.equal((await post('tasks/t1/attachments',{data:png},201)).id,id);
  await post('tasks/t1/attachments',{data:'abcd'},415);
  const q={message:'check',model:'gpt-6.3-astra',files:['页面.ts'],attachmentIds:[id]};
  assert.equal((await post('tasks/t1/chat',q)).text,'ok');
  await post('tasks/t1/chat',{...q,model:'dsh'},400);
  await post('tasks/t1/chat',{...q,attachmentIds:['../x']},400);
  await assert.rejects(imagePaths({...task,id:'t2'},[id]));
  const list=await post('workspace/tree',{workspacePath:ws});
  assert.deepEqual(list.tree.map(x=>x.name),['页面.ts']);
  console.log('PASS attachment boundary, junction, validation, task isolation, UTF-8 budget, model dispatch and workspace lookup');
} finally {
  await server?.shutdown();
  await rm(root,{recursive:true,force:true});
}
