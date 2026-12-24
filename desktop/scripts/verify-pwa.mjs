// Real PWA installation affects desktop shortcuts. Only run in a disposable Linux
// home with an isolated X server and loopback networking.
import {strict as assert} from 'node:assert';
import {createHash,X509Certificate} from 'node:crypto';
import {mkdtemp,readdir,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright-core';
import {phoneTls} from '../phoneTls.mjs';
import {createRelayServer} from '../../backend/src/server.mjs';
import {tcpPort} from '../../backend/src/tcpPort.mjs';

const env=process.env;
assert.equal(process.platform,'linux');
assert.notEqual(process.getuid(),0);
assert.match(env.HOME,/^\/tmp\/neko-pwa-[a-zA-Z0-9]+$/);
assert.equal(await realpath(env.HOME),env.HOME);
for(const key of ['XDG_CONFIG_HOME','XDG_CACHE_HOME','XDG_DATA_HOME','XDG_RUNTIME_DIR']){
  assert.equal(path.dirname(await realpath(env[key])),env.HOME);
}
assert.deepEqual((await readdir('/sys/class/net')).sort(),['lab0','lo']);
const folder=await mkdtemp(path.join(env.HOME,'profile-'));
const ip='127.0.0.1',title='验收离线协作';
const tls=await phoneTls(ip);
const spki=new X509Certificate(tls.cert).publicKey.export({type:'spki',format:'der'});
const pin=createHash('sha256').update(spki).digest('base64');
let offset=0;
const phone={now:()=>Date.now()+offset,addresses:()=>[{address:ip}],tls:async address=>{assert.equal(address,ip);return tls}};
let calls=0;
const server=await createRelayServer({port:0,env:{},seedDemo:false,dataFile:path.join(folder,'tasks.json'),
  orchestration:{phone,checks:{delivery:(_command,out)=>out==='OK'},
    localAgents:[{agentId:'test',modelId:'test',health:{status:'available'},capabilities:{tags:['text']},
      run:async()=>{calls++;return {status:'succeeded',summary:'OK',usage:{input:15,output:3}}}}]}});
const desk=server.desktopPhone;
const start=()=>chromium.launchPersistentContext(path.join(folder,'chromium'),{
  headless:false,chromiumSandbox:true,viewport:null,
  args:['--ignore-certificate-errors-spki-list='+pin,'--disable-default-apps','--no-first-run']
});
let context;
try{
  const api='http://127.0.0.1:'+tcpPort(server)+'/api/orchestration/tasks';
  const workspacePath=await mkdtemp(path.join(folder,'task-'));
  const created=await fetch(api,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({workspacePath,idempotencyKey:'pwa',command:'回答 OK',title,mode:'single',singleAgent:'test',
      approvalPolicy:{plan:'required',merge:'required'}})});
  assert.equal(created.status,201);
  const {task}=await created.json();
  const status=async()=>(await (await fetch(api+'/'+task.id)).json()).task.orchestration.status;
  const link=await desk({action:'start',address:ip,hours:1,task:task.id});
  const manifestId=link.url+'/';
  context=await start();
  console.log('Chromium',context.browser().version());
  const browserSession=()=>context.browser().newBrowserCDPSession();
  let session=await browserSession();
  const main=context.pages()[0];
  await main.goto(manifestId);
  await main.waitForFunction(()=>navigator.serviceWorker?.controller);
  const client=await context.newCDPSession(main);
  const install=await client.send('Page.getInstallabilityErrors');
  assert.deepEqual(install.installabilityErrors,[]);
  assert.equal(await main.evaluate(()=>isSecureContext),true);
  await session.send('PWA.install',{manifestId,installUrlOrBundleUrl:manifestId});
  await session.send('PWA.changeAppUserSettings',{manifestId,displayMode:'standalone'});
  console.log('PASS secure context, no installability errors and PWA.install');
  const launch=async()=>{
    const opened=context.waitForEvent('page',{timeout:30000});
    const {targetId}=await session.send('PWA.launch',{manifestId});
    assert.ok(targetId);
    const page=await opened;
    await page.waitForURL(manifestId);
    await page.waitForLoadState('domcontentloaded');
    assert.equal(await page.evaluate(()=>navigator.onLine),true);
    await page.waitForSelector('#code');
    await page.waitForFunction(()=>matchMedia('(display-mode: standalone)').matches,undefined,{timeout:8000});
    assert.equal(await page.evaluate(()=>sessionStorage.getItem('nekoProof')),null);
    assert.equal(await page.evaluate(()=>localStorage.length),0);
    return page;
  };
  const app=await launch();
  await app.locator('#code').fill(link.code);
  await app.locator('#code').press('Enter');
  await app.waitForFunction(()=>document.querySelector('#check').textContent.length===6);
  const {devices:[device]}=await desk({action:'status'});
  assert.equal(device.check,await app.locator('#check').textContent());
  await desk({action:'allow',id:device.id,check:device.check,approve:true});
  await app.waitForSelector('#work');
  await app.locator('[data-page=approval]').click();
  await app.locator('#approval button.primary').click();
  await app.waitForSelector('#confirm[open]');
  await context.setOffline(true);
  await app.waitForSelector('#offline');
  assert.equal(await app.locator('#work').isVisible(),false);
  assert.equal(await app.locator('#confirm').isVisible(),false);
  await app.reload();
  await app.waitForSelector('#offline');
  assert.equal((await app.locator('body').innerText()).includes(title),false);
  assert.equal(await status(),'awaiting_approval');
  assert.equal(calls,0);
  const cached=await app.evaluate(async()=>(await Promise.all((await caches.keys()).map(async name=>
    (await (await caches.open(name)).keys()).map(r=>new URL(r.url).pathname)))).flat().sort());
  assert.deepEqual(cached,['/','/phone.css','/phone.js','/phone.svg','/phone.webmanifest']);
  console.log('PASS standalone window, pairing, offline reload, five shell files, dismissed approval, zero calls');
  await context.setOffline(false);
  await app.waitForSelector('#work');
  await app.locator('[data-page=approval]').click();
  await app.locator('#approval button.primary').click();
  await app.locator('#yes').click();
  await app.waitForFunction(()=>document.querySelector('#approval').textContent.includes('候选摘要'));
  await app.locator('[data-page=approval]').click();
  await app.locator('#approval button.primary').click();
  await app.locator('#yes').click();
  await app.waitForFunction(()=>document.querySelector('#approval').textContent.includes('已完成'));
  assert.equal(await status(),'completed');
  assert.equal(calls,1);
  console.log('PASS two new explicit approvals, one delivery');
  await context.setOffline(true);
  await app.waitForSelector('#offline');
  await desk({action:'revoke',id:device.id});
  await context.setOffline(false);
  await app.waitForSelector('#code');
  assert.equal(await app.evaluate(()=>sessionStorage.getItem('nekoProof')),null);
  assert.equal((await app.locator('body').textContent()).includes(title),false);
  assert.equal(calls,1);
  console.log('PASS offline revocation, session and task cleared on reconnect');
  assert.equal(await app.locator('#pair button').isEnabled(),true,'pair button remains disabled after offline revocation');
  // Use the gate's injectable clock. Never change the system clock.
  const expired=await desk({action:'renew'});
  offset+=181000;
  const rejection=app.waitForResponse(r=>new URL(r.url()).pathname==='/pair');
  await app.locator('#code').fill(expired.code);
  await app.locator('#code').press('Enter');
  assert.equal((await rejection).status(),410);
  assert.equal((await desk({action:'status'})).devices.length,0);
  await app.waitForSelector('#pair button:enabled');
  const pending=await desk({action:'renew'});
  await app.locator('#code').fill(pending.code);
  await app.locator('#code').press('Enter');
  await app.waitForSelector('#wait');
  const {devices:[late]}=await desk({action:'status'});
  offset+=121000;
  await assert.rejects(desk({action:'allow',id:late.id,check:late.check,approve:true}),/失效/);
  await app.waitForSelector('#pair button:enabled');
  assert.equal(await app.evaluate(()=>sessionStorage.getItem('nekoProof')),null);
  assert.equal(calls,1);
  console.log('PASS expired pairing code and late desktop confirmation refused using the injected verification clock');
  const renewed=await desk({action:'renew'});
  await app.locator('#code').fill(renewed.code);
  await app.locator('#code').press('Enter');
  await app.waitForFunction(()=>document.querySelector('#check').textContent.length===6);
  const {devices:[newDevice]}=await desk({action:'status'});
  assert.notEqual(newDevice.id,device.id);
  assert.equal(newDevice.check,await app.locator('#check').textContent());
  await desk({action:'allow',id:newDevice.id,check:newDevice.check,approve:false});
  await app.waitForSelector('#work');
  assert.equal(await app.locator('#approval button.primary').count(),0);
  assert.equal(calls,1);
  console.log('PASS fresh read-only pairing without reload');
  await app.close();
  await context.close();
  context=await start();
  session=await browserSession();
  const second=await launch();
  assert.equal((await second.locator('body').innerText()).includes(title),false);
  await desk({action:'revoke',id:newDevice.id});
  await session.send('PWA.uninstall',{manifestId});
  if(!second.isClosed())await second.waitForEvent('close',{timeout:10000});
  assert.equal(calls,1);
  await assert.rejects(session.send('PWA.launch',{manifestId}),/not installed|not found|no app|Protocol error \(PWA\.launch\): Failed to launch https:\/\/127\.0\.0\.1:\d+\/$/i);
  console.log('PASS cold standalone relaunch, no retained task or pairing, uninstall, launch refused');
}finally{
  await context?.close();
  await server.shutdown();
  await rm(folder,{recursive:true,force:true});
}
