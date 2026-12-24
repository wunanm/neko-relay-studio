import {tcpPort} from '../../backend/src/tcpPort.mjs';
import {app,BrowserWindow,session} from 'electron';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,appendFileSync} from 'node:fs';
import {mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {X509Certificate} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {createRelayServer} from '../../backend/src/server.mjs';
import {phoneTls} from '../../desktop/phoneTls.mjs';

const folder=mkdtempSync(path.join(os.tmpdir(),'neko-pwa-'));
app.setPath('userData',folder);
const log=(...args)=>{
  console.log(...args);
  if(process.env.NEKO_UI_LOG)appendFileSync(process.env.NEKO_UI_LOG,args.join(' ')+'\n');
};
if(process.env.NEKO_UI_LOG)writeFileSync(process.env.NEKO_UI_LOG,'');
setTimeout(()=>{log('FAIL mobile acceptance exceeded 80 seconds');app.exit(1)},80000);
const ip='127.0.0.1';
async function main(){
  await app.whenReady();
  const workspacePath=await mkdtemp(path.join(folder,'workspace-'));
  let ca,calls=0;
  const phone={addresses:()=>[{address:ip}],tls:async address=>{
    const tls=await phoneTls(address);ca=tls.fingerprint;return tls;
  }};
  const server=await createRelayServer({port:0,env:{},dataFile:path.join(folder,'tasks.json'),seedDemo:false,
    orchestration:{phone,checks:{delivery:(_command,out)=>out==='OK'},
      localAgents:[{agentId:'test',modelId:'test',health:{status:'available'},capabilities:{tags:['text']},
        run:async()=>{calls++;return {status:'succeeded',summary:'OK',usage:{input:15,output:3}}}}]}});
  const desk=server.desktopPhone;
  let win;
  try{
    const api='http://127.0.0.1:'+tcpPort(server)+'/api/orchestration/tasks';
    const response=await fetch(api,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      workspacePath,idempotencyKey:'mobile',command:'回答 OK',title:'核对今日交付',mode:'single',singleAgent:'test',
      approvalPolicy:{plan:'required',merge:'required'}})});
    assert.equal(response.status,201);
    const {task}=await response.json();
    const current=async()=>(await (await fetch(api+'/'+task.id)).json()).task;
    const link=await desk({action:'start',address:ip,hours:1,task:task.id});
    // Pin the exact one-use certificate solely in this isolated memory partition.
    const ses=session.fromPartition('neko-mobile-test');
    ses.setCertificateVerifyProc(({hostname,certificate},cb)=>{
      cb(hostname===ip&&new X509Certificate(certificate.data).fingerprint256===ca?0:-2);
    });
    let posts=0;
    ses.webRequest.onBeforeRequest((d,cb)=>{
      const allowed=new URL(d.url).origin===link.url;
      if(new URL(d.url).pathname==='/approve')posts++;
      cb({cancel:!allowed});
    });
    win=new BrowserWindow({show:false,useContentSize:true,width:390,height:844,
      webPreferences:{session:ses,offscreen:true,contextIsolation:true,sandbox:true,backgroundThrottling:false}});
    const wc=win.webContents;
    wc.on('console-message',e=>{if(e.level==='error')log('browser',e.message.split('#')[0].slice(0,180))});
    log('Isolated window created');
    const network=async offline=>{
      const limits={offline,latency:0,downloadThroughput:-1,uploadThroughput:-1};
      await wc.debugger.sendCommand('Network.emulateNetworkConditions',limits);
      await wc.debugger.sendCommand('Network.overrideNetworkState',limits);
    };
    const js=str=>wc.executeJavaScript(str);
    const wait=async condition=>{
      for(let i=0;i<175;i++){if(await js('Boolean('+condition+')').catch(()=>false))return;await pause(80)}
      throw Error('Timeout '+condition+'; '+await js('document.querySelector("#link")?.textContent+" "+document.querySelector("#message")?.textContent'));
    };
    const click=async selector=>{
      await js('document.querySelector('+JSON.stringify(selector)+').click()');await pause(70);
    };
    const checkLayout=async()=>assert.equal(await js('document.documentElement.scrollWidth<=innerWidth+1'),true);
    const offline=async()=>{
      await network(true);
      await wait('!navigator.onLine&&!document.querySelector("#offline").hidden');
      assert.equal(await js('document.querySelector("#work").hidden&&!document.querySelector("#confirm").open'),true);
    };
    await win.loadURL(link.url+'/#'+link.code);
    await wait('document.querySelector("#check")?.textContent.length===6');
    assert.equal(await js('location.hash'), '');
    const {devices:[device]}=await desk({action:'status'});
    assert.equal(device.check,await js('document.querySelector("#check").textContent'));
    await desk({action:'allow',id:device.id,check:device.check,approve:true});
    await wait('document.querySelector("#approval button.primary")');
    await wait('navigator.serviceWorker?.controller');
    log('PASS paired mobile session and active service worker');
    wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Network.enable');
    const manifest=await wc.debugger.sendCommand('Page.getAppManifest');
    assert.deepEqual(manifest.errors.filter(e=>e.critical),[]);
    assert.equal(JSON.parse(manifest.data).display,'standalone');
    const install=await wc.debugger.sendCommand('Page.getInstallabilityErrors');
    assert.deepEqual(install.installabilityErrors,[]);
    log('Manifest checked, installability',JSON.stringify(install.installabilityErrors));
    const cached=await js('caches.keys().then(async names=>(await Promise.all(names.map(async name=>(await (await caches.open(name)).keys()).map(r=>new URL(r.url).pathname)))).flat().sort())');
    assert.deepEqual(cached,['/','/phone.css','/phone.js','/phone.svg','/phone.webmanifest']);
    assert.equal(await js('localStorage.length'),0);
    await click('[data-page=approval]');
    await checkLayout();
    assert.ok(await js('document.querySelector("#approval").textContent.includes("计划摘要")'));
    await click('#approval button.primary');
    await wait('document.querySelector("#confirm").open');
    await offline();
    await click('#yes');
    assert.equal((await current()).orchestration.status,'awaiting_approval');
    assert.equal(posts,0);
    log('PASS real TLS, paired session, shell-only cache, offline dismissal and no queued approval');
    await win.loadURL(link.url+'/');log('Offline page loaded');
    await wait('!navigator.onLine&&!document.querySelector("#offline").hidden');
    assert.equal(await js('document.body.innerText.includes("核对今日交付")'),false);
    await checkLayout();
    await network(false);
    await wait('!document.querySelector("#work").hidden&&document.querySelector("#approval button.primary")');
    assert.equal(posts,0);assert.equal(calls,0);
    await click('[data-page=approval]');
    await click('#approval button.primary');await click('#yes');
    await wait('document.querySelector("#approval").textContent.includes("候选摘要")');
    assert.equal(calls,1);assert.equal(posts,1);
    await click('[data-page=approval]');
    await checkLayout();
    assert.equal(await js('document.querySelector(".approval-checks").textContent'),'交付检查 · 通过');
    assert.ok(await js('document.querySelector(".approval-digest").getBoundingClientRect().bottom<document.querySelector(".approval-checks").getBoundingClientRect().top'));
    win.webContents.invalidate();await pause(240);
    if(process.env.NEKO_UI_LOG)writeFileSync(path.join(path.dirname(process.env.NEKO_UI_LOG),'phone-390.png'),(await wc.capturePage()).toPNG());
    await click('#approval button.primary');await click('#yes');
    await wait('document.querySelector("#approval").textContent.includes("已完成")');
    assert.equal((await current()).orchestration.status,'completed');
    assert.equal(calls,1);assert.equal(posts,2);
    log('PASS cold offline reload, revalidated plan and candidate, two explicit approvals and one local reply');
    await offline();
    await desk({action:'revoke',id:device.id});
    await network(false);
    await wait('!document.querySelector("#login").hidden&&!sessionStorage.getItem("nekoProof")');
    assert.equal(await js('document.body.textContent.includes("核对今日交付")'),false);
    assert.equal(calls,1);assert.equal(posts,2);
    assert.equal(await js('document.querySelector("#pair button").disabled'),false);
    const renewed=await desk({action:'renew'});
    await js('document.querySelector("#code").value='+JSON.stringify(renewed.code));
    await click('#pair button');
    await wait('document.querySelector("#check").textContent.length===6');
    const {devices:[next]}=await desk({action:'status'});
    assert.notEqual(next.id,device.id);
    assert.equal(next.check,await js('document.querySelector("#check").textContent'));
    await desk({action:'allow',id:next.id,check:next.check,approve:false});
    await wait('!document.querySelector("#work").hidden');
    await desk({action:'revoke',id:next.id});
    await wait('!document.querySelector("#login").hidden&&!sessionStorage.getItem("nekoProof")');
    assert.equal(calls,1);assert.equal(posts,2);
    log('PASS pair again without reloading, read-only grant and second revocation');
    log('PASS revoked while offline, cleared task, no additional calls, 390x844');
  }finally{
    win?.destroy();
    await server.shutdown();
  }
}
main().then(()=>app.exit(0)).catch(e=>{log(e.stack);app.exit(1)});
