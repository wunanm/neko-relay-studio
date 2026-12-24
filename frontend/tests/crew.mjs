// Launch with a clean Electron runtime after building the frontend.
import {app,BrowserWindow} from 'electron';
import {strict as assert} from 'node:assert';
import {appendFileSync,mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import {createRelayServer} from '../../backend/src/server.mjs';
import {tcpPort} from '../../backend/src/tcpPort.mjs';

const folder=mkdtempSync(path.join(tmpdir(),'neko-room-'));
const output=process.env.NEKO_UI_LOG;
if(output)writeFileSync(output,'');
function log(text){console.log(text);if(output)appendFileSync(output,text+'\n')}
app.disableHardwareAcceleration();
app.setPath('userData',folder);
process.env.NEKO_HOME=process.env.HOME=process.env.USERPROFILE=folder;
app.on('window-all-closed',()=>{});
const calls=[];
async function exercise(){
  await app.whenReady();
  const localAgents=['codex','neko:gemini-4-carbon-medium','dsh','claude'].map((agentId,i)=>({
    agentId,modelId:['codex-demo','gemini-demo','deepseek-demo','claude-demo'][i],
    health:{status:'available'},capabilities:{tags:['text']},
    async run({prompt}){
      calls.push({agentId,prompt});
      return {status:'succeeded',summary:['建议在窄屏下收起侧栏，保留右上角的待确认入口。','我会检查侧栏收起后，键盘焦点是否还能回到输入框。','需要保留费用提示。','已确认。'][i],usage:{input:68,output:23}};
    }
  }));
  const server=await createRelayServer({port:0,seedDemo:false,env:{},dataFile:path.join(folder,'tasks.json'),orchestration:{localAgents}});
  const origin='http://127.0.0.1:'+tcpPort(server);
  const api=origin+'/api/orchestration/tasks';
  async function post(url,body){
    const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const data=await response.json();
    if(!response.ok)throw Error(JSON.stringify(data));
    return data;
  }
  const {task}=await post(api,{idempotencyKey:'demo',workspacePath:mkdtempSync(path.join(folder,'work-')),command:'检查工作台布局',
    title:'优化窄屏工作台',mode:'single',singleAgent:'codex',approvalPolicy:{plan:'required',merge:'required'}});
  const room=api+'/'+task.id+'/room';
  const win=new BrowserWindow({show:false,width:1360,height:860,useContentSize:true,webPreferences:{backgroundThrottling:false}});
  const wc=win.webContents;
  const js=s=>wc.executeJavaScript(s);
  const until=async s=>{for(let i=0;i<160;i++){if(await js(s))return;await delay(100)}
    throw Error('timeout '+s+' '+await js('document.body.innerText.slice(-480)'))};
  const snap=async name=>{if(output){
    const [w,h]=win.getContentSize();
    win.setContentSize(w,h+1);await delay(90);win.setContentSize(w,h);
    await js('Promise.all([...document.images].map(i=>i.decode().catch(()=>{}))).then(()=>true)');
    wc.invalidate();await delay(500);writeFileSync(path.join(path.dirname(output),name+'.png'),(await wc.capturePage()).toPNG())}};
  try{
    await win.loadURL(origin);
    await js(`window.q=s=>document.querySelector(s);window.clickText=(s,v)=>Array.from(document.querySelectorAll(s)).find(x=>x.innerText.includes(v)).click();
      window.fill=t=>{const e=q('.crew textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,t);e.dispatchEvent(new Event('input',{bubbles:true}))};true`);
    await until("!!q('.crew-tab')");
    await js("q('.crew-tab').click()");
    await until("!!q('.crew-empty button')");
    await snap('crew-empty');
    const send=async (msg,n)=>{
      await js('fill('+JSON.stringify(msg)+')');
      await until("!q('.crew-compose .crew-cta')?.disabled && !!q('.crew-compose .crew-cta')");
      await js("q('.crew-compose .crew-cta').click()");
      await until("document.querySelectorAll('.crew-message').length==="+n+" && !q('.crew-busy')");
    };
    await send('保留现有角色插画和终端。',1);
    assert.equal(calls.length,0);
    await js("q('.crew-tools button').click()");
    await until("!!q('.crew-picker>button')");
    await js("q('.crew-picker>button').click()");
    await send('小窗口下怎么安排审批入口？',3);
    await js("clickText('.crew-message button','交接')");
    await until("!!q('.crew-picker>button')");
    await js("document.querySelectorAll('.crew-picker>button')[1].click()");
    await send('请从键盘操作的角度再检查一下。',5);
    assert.equal(calls.length,2);
    assert.match(calls[1].prompt,/收起侧栏/);
    assert.doesNotMatch(calls[1].prompt,/保留现有角色/);
    await until("q('.crew-station').innerText.includes('182')");
    await snap('crew-desktop');
    await js("clickText('.crew-message button','开话题')");
    await until("!!q('.crew-thread')");
    await send('此处只讨论角色插画',1);
    await js("clickText('.crew-thread button','返回')");
    await until("document.querySelectorAll('.crew-message').length===5");
    await js("const select=q('.crew select');select.value='codex';select.dispatchEvent(new Event('change',{bubbles:true}))");
    await send('私聊内容',2);
    assert.doesNotMatch(calls[2].prompt,/收起侧栏|只讨论角色/);
    await js("select.value='';select.dispatchEvent(new Event('change',{bubbles:true}))");
    await until("document.querySelectorAll('.crew-message').length===5");
    assert.equal(await js("q('.crew-stream').innerText.includes('私聊内容')"),false);
    log('PASS note, mention, handoff, quote, private and thread boundaries');
    for(let i=0;i<100;i++)await post(room,{key:crypto.randomUUID(),message:'回归测试留言 '+i});
    await js("q('[aria-label=刷新成员和消息]').click()");
    await until("document.querySelectorAll('.crew-message').length===105");
    const top=await js("q('.crew-station').getBoundingClientRect().top");
    await js("q('.crew-stream').scrollTop=0");
    assert.equal(await js("q('.crew-station').getBoundingClientRect().top"),top);
    for(const width of [960,390]){
      win.setContentSize(width,width===960?620:844);
      await delay(450);
      if(width===960)await js("q('.crew-stream').scrollTop=0");
      await snap('crew-'+width);
      assert.ok(await js("q('.crew-chat').scrollWidth<=q('.crew-chat').clientWidth+1"));
      if(await js("q('.crew-drawer').getBoundingClientRect().width>0")){
        await js("q('.crew-drawer').click()");
        await until("q('.crew-station').getBoundingClientRect().width>0");
        assert.ok(await js("q('.crew-station .crew-cta').getBoundingClientRect().right<=innerWidth"));
        await snap('crew-drawer-'+width);
        await js("q('.crew-station header button').click()");
      }
    }
    win.setContentSize(1360,860);await delay(450);
    await js("q('.crew-station .crew-cta').click()");
    await until("!!q('.core-desk [data-step=actions]')");
    assert.equal(calls.length,3);
    log('PASS 105 messages, pinned approval, desktop, 960 and 390, three directed calls only');
  }catch(error){
    await snap('crew-failure');throw error;
  }finally{win.destroy();await server.shutdown()}
}
const timer=setTimeout(()=>{log('FAIL timeout');app.exit(1)},95000);
exercise().then(()=>{clearTimeout(timer);app.exit(0)}).catch(e=>{log('FAIL '+e.stack);app.exit(1)});
