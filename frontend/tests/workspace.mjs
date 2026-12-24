// Run from the repository root with desktop/node_modules/electron/dist/electron.exe frontend/tests/workspace.mjs after building the frontend.
import {tcpPort} from '../../backend/src/tcpPort.mjs';
import {catVariants} from '../../backend/src/store.mjs';
import { watchPreviewFailures } from '../../desktop/previewFailure.mjs';
import { createExtensions } from '../../backend/src/extensions.mjs';
import { createMcpManager } from '../../backend/src/mcpManager.mjs';
import { createSkills } from '../../backend/src/skills.mjs';
let noChanges = true, emptyWorkspace = true;
import { app, BrowserWindow, ipcMain } from 'electron';
import { mkdtempSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';
app.disableHardwareAcceleration();
app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'neko-ui16-')));
const extensions = createExtensions({
  dataFile: path.join(app.getPath('userData'),'tasks.json'),
  stageCounts: () => ({GPT_WORKING:1,NEKO_WORKING:2,SELECT_LANE:1,WAITING_HANDOFF_APPROVAL:0,IN_REVIEW:1,FAILED:1})
});
const out = [],
  log = async (msg) => {
    out.push(msg);
    console.log(msg);
    if (process.env.NEKO_UI_LOG) await writeFile(process.env.NEKO_UI_LOG, out.join('\n'));
  };
let events;
const submissions={posts:0, payload:null};
const task = {
  id: 'demo',
  title: '演示',
  workspacePath: 'C:\\sample\\hello',
  command: 'test',
  stage: 'IN_REVIEW',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  nekoModel: 'carbon',
  gptModel: 'gpt-6.3-astra',
  artifacts: [],
  timeline: [],
  reviewChecklist: [{ id: 'one', label: '确认', checked: false }],
  needsFrontend: true,
  topology: 'relay',
  handoffMode: 'auto',
  handoffPrompt: '',
  lanes: ['A', 'B'].map((id) => ({
    id,
    writtenFiles: [],
    status: 'DONE',
    label: id,
    agentType: 'gpt',
    model: 'gpt-6.3-astra',
    changes: []
  }))
};
const mcp=createMcpManager(path.join(app.getPath('userData'),'tasks.json'));
let mcpCalls=0;
const files = ['a.ts', 'b.ts'];
let cardCalls=0;
const cardCases=[
  ['single','选择风格',['简约','复古'],'neko:gemini-helium-high'],
  ['multi','选择功能',['搜索','归档'],'dsh'],
  ['form','填写需求',['名称','主题'],'neko:claude-opus'],
  ['review','交付确认',['核对变更','检查测试'],'gpt-6.3-astra'],
  ['unknown','无效卡片',['未知操作'],'dsh']
];
const skills = createSkills({dataFile:path.join(app.getPath('userData'),'tasks.json'),get:()=>task});
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1'),
    p = url.pathname;
  const json = (value, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (p==='/api/mcp' || p==='/test-mcp') {
    let raw='';
    for await (const chunk of req) raw+=chunk;
    const body=JSON.parse(raw);
    if(p==='/api/mcp') {
      try{return json(await mcp.manage(body));}
      catch(e){return json({error:e.message},e.status||500);}
    }
    const reply=result=>json({jsonrpc:'2.0',id:body.id,result});
    if(body.method==='initialize')return reply({protocolVersion:'2025-11-25',capabilities:{tools:{}}});
    if(body.method==='notifications/initialized'){res.writeHead(202);res.end();return;}
    if(body.method==='ping')return reply({});
    if(body.method==='tools/list')return reply({tools:[{name:'echo',description:'回显本地测试文本',inputSchema:{type:'object',required:['message']}}]});
    if(body.method==='tools/call'){mcpCalls++;return reply({content:[{type:'text',text:body.params.arguments.message}]});}
    return json({},400);
  }
  if (!p.startsWith('/api/')) {
    if (p !== '/' && !/^\/(assets|sprites)\/[a-zA-Z0-9._-]+$/.test(p)) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const b = await readFile('frontend/dist' + (p === '/' ? '/index.html' : p));
      res.setHeader(
        'Content-Type',
        p.endsWith('.js')
          ? 'text/javascript'
          : p.endsWith('.css')
            ? 'text/css'
            : p.endsWith('.png')?'image/png': p.endsWith('.webp')
              ? 'image/webp'
              : 'text/html'
      );
      res.end(b);
    } catch {
      res.writeHead(404);
      res.end();
    }
    return;
  }
  if (p === '/api/skills') {
    let body='';
    for await(const chunk of req) body+=chunk;
    try { return json(await skills.manage(JSON.parse(body))); }
    catch(e) { return json({error:e.message},e.status || 500); }
  }
  if(p.endsWith('/chat')){
    let body='';
    for await(const chunk of req)body+=chunk;
    const input=JSON.parse(body);
    const [type,title,items,model]=cardCases[cardCalls++];
    if(!input.cards)return json({error:'missing card opt-in'},400);
    const text='请核对\n<neko-ui>'+JSON.stringify({type,title,items})+'</neko-ui>';
    if(type==='single'){
      const frame={taskId:task.id,streamId:input.clientStreamId,seq:1,type:'message_delta',phase:'chat',model,textDelta:text.slice(0,24)};
      events.write('event: chat_delta\ndata: '+JSON.stringify(frame)+'\n\n');
      await wait(650);
    }
    return json({model,text,cards:true,usage:type==="single"?{input:51,output:23,cached:13}:undefined});
  }
  if (p === '/api/orchestration/channels') return json({channels:[],people:[]});
  if (p === '/api/extensions') {
    if (req.method === 'GET') return json(await extensions.list());
    let body = '';
    for await (const chunk of req) body += chunk;
    try { return json(await extensions.execute(JSON.parse(body))); }
    catch (e) { return json({error:e.message},e.status || 500); }
  }
  if (p === '/api/events') {
    events = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': open\n\n');
    return;
  }
  if (p === '/api/health') return json({ ok: true, bridges: { neko: {}, gpt: {} } });
  if (p === '/api/models')
    return json({
      reasoningEfforts: ['low', 'medium', 'high'],
      gptModels: ['gpt-6.3-astra', 'gpt-6.2-sol'].map((id) => ({
        id,
        label: id,
        defaultEffort: 'high',
        reasoningEfforts: ['low', 'medium', 'high']
      })),
      nekoModels: [],
      agents: { others: [], dsh: true, neko: false, codex: true }
    });
  if (p === '/api/tasks' && req.method === 'POST') {
    submissions.posts++;
    let body = '';
    for await (const c of req) body += c;
    submissions.payload = JSON.parse(body);
    await wait(650);
    return json({ error: 'synthetic' }, 409);
  }
  if (p === '/api/tasks') return json({ tasks: emptyWorkspace ? [] : [task] });
  if (p.endsWith('/limits')) {
    let body = '';
    for await (const c of req) body += c;
    if (!JSON.parse(body).force) return json({ error: 'fixture offline' }, 503);
    return json({ windows: [{ minutes: 300, used: 37 }], neko: 'Gemini\t5h\t24%', money: { coupons: 6 } });
  }
  if (p.endsWith('/logs')) return json({ logs: [] });
  if (p.endsWith('/tree'))
    return json({
      tree: files.map((name) => ({ name, path: name, kind: 'file', size: 12 })),
      root: 'fixture'
    });
  if (p.endsWith('/file')) {
    const name = url.searchParams.get('path');
    await wait(name === 'a.ts' ? noChanges ? 3200 : 700 : 110);
    return json({ content: name + ' content' });
  }
  if (p.endsWith('/diff')) {
    if (noChanges) return json({isGitRepo:true,summary:{filesChanged:0,additions:0,deletions:0},files:[]});
    const name = url.searchParams.get('laneId') || 'main';
    await wait(name === 'A' ? 700 : 100);
    return json({
      isGitRepo: true,
      branch: name,
      summary: { filesChanged: 1, additions: 1, deletions: 0 },
      files: [
        {
          path: 'src/' + name + '.ts',
          status: 'M',
          additions: 1,
          deletions: 0,
          hunks: [{ header: 'hunk', lines: [{ type: 'add', content: name, newLine: 1 }] }]
        }
      ]
    });
  }
  if (p.endsWith('/check-bridge')) return json({ dsh: true });
  return json([]);
});
(async () => {
  await app.whenReady();
  const roster=[
    {provider:'openai',id:'codex',model:'gpt',name:'Codex',enabled:true,status:'unknown'},
    ...catVariants.map(m=>({provider:'antigravity',id:'neko:'+m.modelId,model:m.modelId,
      name:m.displayName,enabled:true,status:'available',remaining:68})),
    {provider:'dsh',id:'dsh',model:'deepseek',name:'大肥鱼',enabled:true,status:'available'}
  ];
  let checks=0;
  ipcMain.handle('desktop:members',(_event,body)=>{
    if(body.action==='environment')return {node:'22',shell:'PowerShell',agy:true,codex:true};
    if(body.action==='test')checks++;
    if(body.action==='toggle')for(const m of roster){
      if(body.allTiers?m.provider==='antigravity':m.id===body.id)m.enabled=body.enabled;
    }
    return {done:true,members:roster,encryption:false};
  });
  ipcMain.handle('desktop:terminalPosition',()=>null);
  ipcMain.handle('desktop:phone',()=>({enabled:false}));
  ipcMain.handle('desktop:maintenance',()=>({}));
  ipcMain.handle('desktop:extensions',()=>({plugins:[],acp:[]}));

  await new Promise((resolve) => server.listen(0, '127.0.0.1', ()=>resolve(undefined)));
  const win = new BrowserWindow({
    show: false,
    width: 1380,
    height: 860,
    webPreferences: { preload: path.resolve('desktop/preload.cjs'), offscreen: true, backgroundThrottling: false }
  });
  watchPreviewFailures(win.webContents);
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error') out.push(e.message);
  });
  const js = (s) => win.webContents.executeJavaScript(s);
  const check = async (s, label) => {
    for (let i = 0; i < 95; i++) {
      if (await js(s)) {
        await log('PASS ' + label);
        return;
      }
      await wait(70);
    }
    throw Error(label + ' ' + (await js('document.body.innerHTML.slice(-430)')));
  };
  const push = (key, data) => events.write('event: ' + key + '\ndata: ' + JSON.stringify(data) + '\n\n');
  const update = async (stage) => {
    task.stage = stage;
    task.updatedAt = new Date().toISOString();
    push('task_updated', { task });
    await wait(150);
  };
  try {
    await win.loadURL('http://127.0.0.1:' + tcpPort(server) + '/');
    await js(
      "window.q=s=>document.querySelector(s);window.all=s=>[...document.querySelectorAll(s)];window.click=(s,t)=>all(s).find(b=>b.textContent.trim().startsWith(t)).click();window.tab=t=>all('.pane-tabs button').find(b=>b.textContent.includes(t)).click();window.fill=(s,v)=>{const e=q(s);Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value').set.call(e,v);e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}))};window.key=(k,o={})=>{document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true,cancelable:true,...o}));};void 0;"
    );
const scene = async (id) => {
      await check("!!q('.orca-main [data-scene="+id+"] img')", 'state '+id);
      await check("q('.orca-main [data-scene="+id+"] img').naturalWidth > 0 && !q('.orca-main [data-scene="+id+"] img').hidden",'image '+id);
      if (process.env.NEKO_SCENE_OUTPUT) {
        await js("q('.orca-main [data-scene="+id+"] img').decode()");
        await wait(850);
        win.webContents.invalidate();
        await wait(180);
        const im = await win.webContents.capturePage();
        await writeFile(path.join(process.env.NEKO_SCENE_OUTPUT,id+'.png'),im.resize({width:950}).toPNG());
      }
    };
    await check("!!q('.n-rail .n-bottom') && !q('.orca-ide').offsetWidth",'desktop opens in messages');
    await js("q('.n-rail .n-bottom').click()");
    await check("q('.orca-ide').offsetWidth>0 && !q('.n-app')",'workbench opens from messages');
    await scene('welcome');
    await check("all('.ext-launch').some(b=>b.textContent.includes('Agent 接入中心'))","member center loaded");
    await js("click('.ext-launch','Agent 接入中心')");
    await check("all('.mc-member').length===3 && all('.mc-antigravity img').length===1 && q('.mc-antigravity img').naturalWidth>0 && q('#mc-models').hidden && q('.mc-title small').textContent.includes('已启用 3 个连接')", 'single Antigravity connection and avatar');
    const catAvatar=()=>js("q('.mc-antigravity .chibi-avatar-frame').className.match(/chibi-neko-(carbon|neon|hydrogen|helium)/)[1]");
    const portraits=[await catAvatar()];
    const captureMembers=async name=>{
      if(!process.env.NEKO_SCENE_OUTPUT)return;
      await wait(250);
      const im=await win.webContents.capturePage();
      await writeFile(path.join(process.env.NEKO_SCENE_OUTPUT,name+'.png'),im.toPNG());
    };
    await captureMembers('members');
    await js("click('.mc-antigravity button','测试连接');q('.mc-disclose').focus()");
    await check("!q('.mc-antigravity .mc-actions button').disabled && q('.mc-antigravity').textContent.includes('68%')",'shared connection result');
    if(checks!==1)throw Error('expected a single provider test');
    await check("document.activeElement===q('.mc-disclose')",'model settings focused');
    win.webContents.debugger.attach('1.3');
    try{
      for(const type of ['keyDown','keyUp'])await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{
        type,code:'Enter',key:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,...(type==='keyDown'&&{text:'\r'})});
    }finally{win.webContents.debugger.detach()}
    await check("!q('#mc-models').hidden && all('.mc-tiers').length===4 && all('.mc-tiers button').length===15 && all('.mc-antigravity img').length===1",'keyboard expands all four models without repeated avatars');
    await js("q('.mc-tiers button').click()");
    await check("all('.mc-tiers button[aria-pressed=true]').length===14",'toggle only one tier');
    await captureMembers('members-expanded');
    win.setContentSize(390,760);
    await check("innerWidth===390 && q('.mc').scrollWidth<=q('.mc').clientWidth && all('.mc-tiers button').every(b=>b.scrollWidth<=b.clientWidth)",'narrow member settings fit');
    await captureMembers('members-narrow');
    await js("click('.mc-tier-heading button','全部停用')");
    await check("q('.mc-antigravity small').textContent==='已停用' && q('.mc-title small').textContent.includes('已启用 2 个连接')",'disable Antigravity without changing others');
    await js("click('.mc-tier-heading button','全部启用')");
    await check("all('.mc-tiers button[aria-pressed=true]').length===15",'all tiers restored');
    if(await catAvatar()!==portraits[0])throw Error('avatar changed during connection or tier update');
    await js("click('.mc-title button','添加 API')");
    await check("!!q('.mc-form')",'API editor opens');
    await js("click('.mc-form button','取消')");
    await check("!!q('.mc-antigravity img')",'roster returns after editor');
    if(await catAvatar()!==portraits[0])throw Error('avatar changed after returning from editor');
    await js("q('.mc [aria-label=关闭接入中心]').click()");
    win.setContentSize(1380,860);
    await check("!q('.mc') && innerWidth===1380",'leave member center');
    while(portraits.length<8){
      await js("click('.ext-launch','Agent 接入中心')");
      await check("all('.mc-antigravity img').length===1 && q('.mc-antigravity img').naturalWidth>0 && !q('.mc-antigravity img').hidden",'loaded single portrait on opening '+(portraits.length+1));
      const portrait=await catAvatar();
      if(portrait===portraits.at(-1))throw Error('repeated Antigravity portrait');
      portraits.push(portrait);
      if(portraits.length<=4)await captureMembers('members-'+portrait);
      await js("q('.mc [aria-label=关闭接入中心]').click()");
      await check("!q('.mc')",'closed member center '+portraits.length);
    }
    for(const round of [portraits.slice(0,4),portraits.slice(4)]){
      if(new Set(round).size!==4)throw Error('incomplete portrait rotation: '+round.join(', '));
    }
    await log('PASS two Antigravity avatar rounds: '+portraits.join(' > '));
    await js("click('.ext-launch','扩展中心')");
    await check("q('.ext-dialog').open && q('.ext-dialog article button')?.textContent==='启用'", 'extension initially disabled');
    await js("click('.ext-dialog button','启用')");
    await check("!!q('.ext-permission button:not(:disabled)') && !q('.ext-dialog dl')", 'enable alone cannot read counts');
    await js("click('.ext-dialog button','允许读取')");
    await check("all('.ext-dialog dd').map(x=>x.textContent).join(',')==='6,3,2,1'", 'authorized task overview');
    await js("click('.ext-dialog button','撤销授权')");
    await check("q('.ext-permission button:not(:disabled)')?.textContent==='允许读取' && !q('.ext-dialog dl')", 'revoke clears overview');
    await js("click('.ext-dialog button','停用')");
    await check("q('.ext-dialog article button')?.textContent==='启用'", 'disable extension');
    await js("click('.ext-tabs button','技能')");
    await check("!!q('.skill-empty')", 'empty skill library');
    await js("click('.skills button','导入技能')");
    await check("!!q('.skills textarea')", 'skill importer');
    await js("const dt=new DataTransfer();dt.items.add(new File(['# UI示例\\n测试文本'], 'SKILL.md'));const fi=q('.skills input');fi.files=dt.files;fi.dispatchEvent(new Event('change',{bubbles:true}));void 0");
    await check("q('.skills pre')?.textContent.includes('测试文本') && q('.skills footer button:last-child').disabled", 'file preview requires explicit target');
    await js("click('.skill-models button','小克');const sel=q('.skills select');sel.value='*';sel.dispatchEvent(new Event('change',{bubbles:true}));void 0");
    await check("!q('.skills footer button:last-child').disabled",'explicit global scope');
    await js("click('.skills button','确认导入')");
    await check("q('.skills article small')?.textContent.includes('已停用') && q('.skill-scope').textContent.includes('小克')", 'imported skill stays disabled');
    await js("click('.skills button','启用')");
    await check("q('.skills article small')?.textContent.includes('已启用')", 'enable scoped skill');
    await js("click('.skills button','查看与设置')");
    await check("q('.skill-models [aria-pressed=true]')?.textContent==='小克'", 'remember skill targets');
    await js("click('.skill-models button','GPT')");
    await js("click('.skills button','保存并停用')");
    await check("q('.skills article small')?.textContent.includes('已停用') && q('.skill-scope').textContent.includes('GPT')", 'skill scope change resets authorization');
    await js("click('.skills button','移除')");
    await js("click('.skills button','确认移除')");
    await check("!!q('.skill-empty')",'remove skill copy');
    await js("click('.ext-tabs button','MCP')");
    await check("!!q('.mcp .skill-empty')",'MCP empty list');
    await js("click('.mcp button','添加服务')");
    await js("fill('.mcp input','本地试验');fill('.mcp [type=url]',location.origin+'/test-mcp')");
    await js("click('.mcp button','保存服务')");
    await check("!!q('.mcp [data-status=offline]')",'MCP defaults offline');
    await js("click('.mcp button','连接')");
    await check("!!q('.mcp-tool') && !q('.mcp-input')",'MCP discovery is unprivileged');
    await js("click('.mcp button','刷新状态')");
    await check("!!q('.mcp [data-status=online] .mcp-tool button:not(:disabled)')",'MCP live ping');
    await js("click('.mcp button','授权本次连接')");
    await check("q('.mcp-tool').innerText.includes('填写参数')",'MCP opt-in');
    await js("click('.mcp button','填写参数')");
    await js("fill('.mcp textarea','bad')");
    await js("click('.mcp button','核对参数')");
    await check("!!q('.mcp-error')",'MCP invalid JSON rejected');
    await js("fill('.mcp textarea',JSON.stringify({message:'本机回显'}))");
    await js("click('.mcp button','核对参数')");
    await check("q('.mcp textarea').readOnly",'MCP preview locked');
    if(mcpCalls)throw Error('early call');
    await js("click('.mcp button','确认调用')");
    await check("q('.mcp-result pre')?.textContent==='本机回显' && !q('.mcp-log').textContent.includes('本机回显')",'MCP result and private log');
    if(mcpCalls!==1)throw Error('MCP duplicated');
    await js("click('.mcp button','撤销授权')");
    await check("!q('.mcp-input') && !q('.mcp-result')",'MCP revoke clears display');
    await js("click('.mcp button','停用并断开')");
    await check("!!q('.mcp [data-status=offline]') && !q('.mcp-tool')",'MCP disable');
    await js("click('.mcp button','移除')");
    await js("click('.mcp button','确认移除')");
    await check("!!q('.mcp .skill-empty')",'MCP remove');
    await js("click('.ext-tabs button','内置扩展')");
    await check("!!q('[data-extension=openui] button:not(:disabled)')",'OpenUI registered');
    await js("click('[data-extension=openui] button','启用')");
    await check("!!q('[data-extension=openui] .ext-permission button:not(:disabled)')",'OpenUI requires grant');
    await js("click('[data-extension=openui] button','允许交互')");
    await check("q('[data-extension=openui] .ext-permission button')?.textContent==='撤销授权'",'OpenUI granted');
    await js("q('.ext-dialog header button').click()");
await js("q('.scene-switch').click()");
    await check("q('.scene-gallery').open && all('.scene-options [data-option]').length===7", 'seven selectable characters');
    for (const id of ['carbon','neon','hydrogen','helium','gpt','claude','fish']) {
      await js("q('[data-option="+id+"]').click()");
      await check("all('.scene-samples [data-character="+id+"] img').length===8 && all('.scene-samples img').every(im=>im.complete && im.naturalWidth>0)", 'all eight images '+id);
      await js("Promise.all(all('.scene-samples img').map(im=>im.decode())).then(()=>true)");
      const special = { fish:'fish-rice.webp', claude:'claude-tea.webp', gpt:'gpt-books.webp' }[id];
      if(id==='helium'){
        await check("all('.scene-samples img').every(img=>img.src.endsWith('/sprites/helium-atlas.webp')&&img.complete&&img.naturalWidth>0)",'Gemini clip artwork');
        await check("new Set(all('.scene-samples img').map(img=>img.style.left+'/'+img.style.top)).size===8",'Gemini clip in eight distinct poses');
      }
      else if (special) {
        await check("q('.scene-samples [data-scene=loading] img').src.endsWith('/sprites/"+special+"') && all('.scene-samples .scene-cell').length===7", 'custom loading scene only '+id);
      } else {
        await check("q('.scene-samples [data-scene=loading] img').src.endsWith('/sprites/"+(id==='carbon'?'carbon-loading-scene':id+'-atlas')+".webp')", 'keep yarn scene '+id);
      }
      if(process.env.NEKO_SCENE_OUTPUT) {
        await wait(350);
        win.webContents.invalidate();
        await wait(140);
        const bounds=await js("(()=>{let {x,y,width,height}=q('.scene-gallery').getBoundingClientRect();return {x:Math.floor(x),y:Math.floor(y),width:Math.ceil(width),height:Math.ceil(height)}})()");
        await writeFile(path.join(process.env.NEKO_SCENE_OUTPUT,'gallery-'+id+'.png'),(await win.webContents.capturePage(bounds)).toPNG());
      }
    }
    await js("click('.scene-gallery footer button','取消')");
    await check("!q('.scene-gallery').open && !q('.scene-options') && !!q('.orca-main [data-character=carbon]')", 'cancel leaves character unchanged');
    await js("q('.scene-switch').click()");
    await check("q('.scene-gallery').open && !!q('[data-option=fish]')",'reopen gallery');
    // Close and reopen in the same turn. Check the rendered result only
    // after the native close event and the following React update.
    await js(`(() => {
      const dialog = q('.scene-gallery');
      window.gallerySettled = false;
      dialog.addEventListener('close', () => {
        const reopened = dialog.open;
        requestAnimationFrame(() => requestAnimationFrame(() => { window.gallerySettled = reopened; }));
      }, { once:true });
      q('[data-option=helium]').click();
      click('.scene-gallery footer button','取消');
      q('.scene-switch').click();
    })()`);
    await check(
      "window.gallerySettled && q('.scene-gallery').open && all('.scene-options [data-option]').length===7 && q('.scene-options button')?.ariaPressed==='true' && all('.scene-samples img').length===8 && !!q('.scene-gallery footer')",
      'late close keeps reopened gallery and resets unconfirmed selection'
    );
    await js("q('[data-option=fish]').click()");
    await wait(100);
    await js("click('.scene-gallery footer button','应用')");
    await check("!!q('.orca-main [data-character=fish]') && localStorage.getItem('neko.scene.character')==='fish'",'pin whale maid');
    await wait(120);
    await js("q('.scene-switch').click()");
    await check("q('[data-option=fish]')?.ariaPressed==='true'",'remember choice');
    await js("click('.scene-options button','跟随任务')");
    await wait(100);
    await js("click('.scene-gallery footer button','应用')");
    await check("!!q('.orca-main [data-character=carbon]')",'automatic mode restored');
    if (submissions.posts !== 0) throw Error('Changing scene dispatched a task');
    await log('PASS illustration changes never dispatch a task');

    emptyWorkspace=false;
    await js("q('.sidebar-status-card button').click()");
    await check("!!q('.card-review textarea')",'task list refreshed');
    await js("tab('预览')");
    await check("!!q('.url-input')",'preview opens');
    const target = createServer((_req,res)=>res.end('reconnected'));
    await new Promise(resolve=>target.listen(0,'127.0.0.1',()=>resolve(undefined)));
    const port = tcpPort(target);
    await new Promise(resolve=>target.close(resolve));
    await js("fill('.url-input','http://127.0.0.1:"+port+"/')");
    await js("q('.url-bar-form').requestSubmit()");
    await check("q('.iframe-stage')?.innerText.includes('重新连接')",'failed localhost preview offers retry');
    await scene('offline');
    await new Promise(resolve=>target.listen(port,'127.0.0.1',()=>resolve(undefined)));
    await js("click('.iframe-stage button','重新连接')");
    await check("!!q('.iframe-stage iframe')",'retry opens fresh preview frame');
    await wait(320);
    if(!win.webContents.mainFrame.frames.some(frame=>frame.url==='http://127.0.0.1:'+port+'/')) throw Error('preview retry did not connect');
    await log('PASS recovered preview');
    await js("tab('终端')");
    target.close();
    await scene('sleep');
    await js("tab('文件')");
    await scene('files');
    await js("q('.tree-file').click()");
    await scene('loading');
    await js("tab('Diff')");
    await scene('diff');
    noChanges=false;
    await js("tab('编排')");
    await update('APPROVED');
    await scene('approved');
    task.team={solo:true,worker:'dsh',files:[],phase:'ready',events:[],calls:1,fixes:0};
    await update('APPROVED');
    await check("!!q('[data-scene=approved][data-character=fish]') && !!q('.neko-rail .speaker-fish .is-portrait')",'fish team artwork and portrait');
    task.team={...task.team,worker:'neko:claude-opus',solo:false,phase:'review',reviewer:'gpt-6.3-astra'};
    await update('APPROVED');
    await check("!!q('[data-scene=approved][data-character=gpt]')",'reviewer artwork');
    task.team.phase='ready';
    await update('APPROVED');
    await check("!!q('[data-scene=approved][data-character=claude]')",'Claude worker artwork');
    delete task.team;
    task.nekoModel='hydrogen';
    await update('APPROVED');
    await check("!!q('[data-scene=approved][data-character=hydrogen]')",'hydrogen task artwork');
    task.nekoModel='carbon';
    await update('FAILED');
    await scene('error');
    await update('NEKO_WORKING');
    await check("q('.neko-rail .chibi-neko.neko-bob')?.offsetWidth===48 && q('.neko-rail .chibi-gpt.neko-breathe')?.offsetWidth===48",'neko working and GPT idle');
    task.codexRunning=true;
    await update('GPT_WORKING');
    await check("q('.neko-rail .chibi-gpt.neko-bob')?.offsetWidth===48 && q('.neko-rail .chibi-neko.neko-breathe')?.offsetWidth===48",'GPT working and neko idle');
    task.codexRunning=false;
    await update('IN_REVIEW');
    win.setContentSize(1000,700);

    await check("!!q('.card-review textarea')", 'review mounted');
    await js("fill('.card-review textarea','draft');q('.neko-ck-row input').click()");
    await wait(100);
    await update('IN_REVIEW');
    await check(
      "q('.card-review textarea').value==='draft'&&q('.neko-ck-row input').checked",
      'SSE preserves note and checklist'
    );
    await js("tab('对话')");
    await check("!!q('.composer .ctx-pill-trigger')", 'context trigger');
    await wait(250);
    const askCard = async i=>{
      await js("fill('.composer textarea','示例"+i+"')");
      await check("!!q('.composer .btn-neko:not(:disabled)')",'OpenUI ready '+i);
      await js("q('.composer .btn-neko').click()");
      if(!i)await check("q('.neko-live-body')?.innerText.includes('正在整理') && !q('.neko-interactive')",'OpenUI incomplete SSE inert');
      if(i<4)await check("!!q('[data-kind="+cardCases[i][0]+"] button')",'OpenUI rendered '+cardCases[i][3]);
    };
    for(let i=0;i<5;i++)await askCard(i);
    await check("all('.neko-interactive').length===4 && document.body.innerText.includes('无效卡片')",'OpenUI invalid text fallback');
    await js("fill('.composer textarea','保留草稿');q('[data-kind=single] input').click()");
    await js("q('[data-kind=single] button').click()");
    await check("q('.composer textarea').value.includes('保留草稿') && q('.composer textarea').value.includes('简约')",'OpenUI append to draft');
    await js("all('[data-kind=multi] input').forEach(x=>x.click())");
    await js("q('[data-kind=multi] button').click()");
    await check("q('.composer textarea').value.includes('搜索、归档')",'OpenUI multi selection');
    await js("fill('[data-kind=form] label:first-child input','测试')");
    await check("q('[data-kind=form] button').disabled",'OpenUI form requires all fields');
    await js("fill('[data-kind=form] label:last-child input','星空')");
    await js("q('[data-kind=form] button').click()");
    await check("q('.composer textarea').value.includes('主题：星空') && all('.neko-interactive').every(x=>x.scrollWidth<=x.clientWidth+1)",'OpenUI form draft and width');
    await js("q('[data-kind=form] button').click()");
    await check("q('.composer textarea').value.split('主题：星空').length===2 && !!q('[data-kind=form] [role=alert]')",'OpenUI multiline duplicate blocked');
    win.setContentSize(390,760);
    await wait(350);
    await log('Card widths '+await js("JSON.stringify([innerWidth,all('.neko-interactive').map(x=>[x.offsetWidth,x.scrollWidth,x.getBoundingClientRect().right])])"));
    await check("innerWidth<=390 && all('.neko-interactive').length===4 && all('.neko-interactive').every(el=>el.offsetWidth>150 && el.getBoundingClientRect().right<=innerWidth && el.scrollWidth<=el.clientWidth+1)",'OpenUI 390px layout');
    win.setContentSize(1000,700);
    await wait(200);
    await js("q('[data-kind=review] button').click()");
    await check("!!q('.card-review textarea')",'OpenUI approval goes to human review');
    if(cardCalls!==5)throw Error('card submitted automatically');
    await js("tab('对话')");
    await check("all('.neko-interactive').length===4 && q('.composer textarea').value.includes('星空')",'OpenUI history replay with draft');
    await js("fill('.composer textarea','');click('.ext-launch','扩展中心')");
    await check("!!q('[data-extension=openui] .ext-permission button:not(:disabled)')",'OpenUI reopen');
    await check("all('.card-metrics tbody tr').length===4 && all('.card-metrics tbody tr').some(tr=>tr.cells[0].textContent.startsWith('大肥鱼')&&tr.cells[1].textContent==='2'&&tr.cells[2].textContent==='1/2'&&tr.cells[3].textContent==='1')",'OpenUI family counters and invalid result');
    await check("all('.card-metrics tbody tr').some(tr=>tr.cells[0].textContent.startsWith('猫猫')&&Array.from(tr.cells).slice(-3).map(td=>td.textContent).join('/')==='51/23/13')",'OpenUI separate input, output and cached tokens');
    await js("click('[data-extension=openui] button','撤销授权')");
    await check("!q('.neko-interactive') && document.body.textContent.includes('• 简约')",'OpenUI revoke restores text');
    await js("q('.ext-dialog header button').click()");
    const clickContext = async () => {
      await wait(180);
      const point = await js("(()=>{const el=q('.ctx-pill-trigger'),r=el.getBoundingClientRect(),x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2);if(!el.contains(document.elementFromPoint(x,y)))throw Error('covered');return {x,y}})()");
      for (const type of ['mouseDown','mouseUp'])
        win.webContents.sendInputEvent({ ...point, type, button:'left', clickCount:1 });
    };
    await clickContext();
    await check("q('.ctx-pill-trigger').ariaExpanded==='true' && !!q('.ctx-cache-foot')", 'context breakdown opens');
    await check("!q('.ctx-cache-bar') && q('.ctx-cache-foot').innerText.includes('暂不可用')", 'no invented cache rate');
    await js("q('.ctx-pill-trigger').click();q('.chat-scope summary').click()");
    await check("q('.chat-scope').open && all('.chat-scope input').length===2", 'history sharing controls');
    await js("q('.composer .model-trigger').click()");
    await check("!!q('.model-item')", 'chat picker opens');
    await js("key('Escape');tab('编排')");
    win.setContentSize(1380,860);
    await check("q('.quota-warning')?.innerText.includes('未同步') && !q('.rail-heading button').disabled", 'quota error visible');
    await js("q('.rail-heading button').click()");
    await check("!q('.quota-warning') && q('.neko-rail').innerText.includes('63%') && q('.neko-rail').innerText.includes('24%')", 'quota refresh recovers both meters');
    await check("!q('.neko-rail').innerText.includes('百炼券')", 'no standalone coupon without fish');
    const fishQuota = "q('.neko-rail .speaker-fish')?.closest('.neko-card').querySelector('.rail-actor-head + .rail-quota-box strong')?.textContent === '¥ 6.00' && q('.neko-rail').innerText.split('百炼券').length === 2";
    task.team = {solo:true,worker:'dsh',members:['dsh'],phase:'ready',events:[],files:[],calls:1,fixes:0};
    await update('IN_REVIEW');
    await check("all('.neko-rail .rail-actor-name').length===1 && q('.rail-actor-name').innerText.includes('大肥鱼') && !q('.avatar-stack .chibi-gpt')", 'solo fish identity');
    await check(fishQuota, 'solo coupon under fish header');
    task.team = {...task.team,solo:false,members:['neko','dsh','kimi'],planner:'neko',reviewer:'kimi',
      events:['neko','dsh','kimi'].map(model=>({model,at:task.updatedAt,role:'建议',note:'fixture',usage:{input:100,output:12,cached:0}}))};
    task.artifacts = [{path:'src/main.ts',author:'dsh',updatedAt:task.updatedAt}];
    await update('IN_REVIEW');
    await check("all('.neko-rail .rail-actor-name').length===3 && all('.avatar-stack > *').length===3", 'team avatar stack');
    await check(fishQuota, 'team coupon under fish header only');
    await check("q('.line-counts')?.innerText.includes('+1') && q('.line-counts').innerText.includes('−0')", 'file delta on review');
    await js("all('.neko-mini-row').find(el=>el.innerText.includes('实现与审查')).click()");
    await check("all('.activity .team-activity-row').length===3", 'review timeline');
    await js("fill('.activity-controls select','kimi')");
    await check("all('.activity .team-activity-row').length===1 && q('.activity .step-number').innerText.includes('#3')", 'filter keeps sequence');
    await js("tab('对话')");
    await clickContext();
    await check("all('.ctx-agent').length===3 && q('.ctx-agent').innerText.includes('0.0%') && q('.ctx-popover').getBoundingClientRect().top>=0", 'wide pointer opens member reports');
    await js("key('Escape')");
    await check("!q('.ctx-popover') && document.activeElement===q('.ctx-pill-trigger')", 'escape restores context focus');
    await js("click('.header-controls button','分屏')");
    await check("all('.orca-pane').length===2 && !q('.neko-rail')", 'split hides rail');
    await clickContext();
    await check("!!q('.ctx-popover') && q('.ctx-popover').getBoundingClientRect().right<=innerWidth", 'split pointer opens visible context');
    await js("key('Escape');tab('编排')");
    await js("click('.header-controls button','分屏')");
    task.artifacts = [];
    delete task.team;
    win.setContentSize(1000,700);
    await update('NEKO_WORKING');
    // During a split-view transition the previous review textarea can still be
    // mounted. Edit only the active handoff field, then prove the second event
    // arrived by checking the changed responsibility alongside the local draft.
    const summaryField = '.relay-pane-scroll textarea[placeholder^="写下猫猫第一棒"]';
    const summaryValue = `q('${summaryField}')?.value`;
    const roleChanged = "all('.relay-pane-scroll .neko-chip.c-neko').some(el=>el.textContent.includes('纯架构契约'))";
    await check(`!!q('${summaryField}') && !${roleChanged}`, 'handoff summary mounted');
    await js(`fill('${summaryField}','summary')`);
    await check(`${summaryValue}==='summary'`, 'handoff draft entered');
    task.needsFrontend = false;
    await update('NEKO_WORKING');
    await check(`${roleChanged} && ${summaryValue}==='summary'`, 'SSE preserves summary');
    task.needsFrontend = true;
    await update('SELECT_LANE');
    await js("tab('Diff')");
    await wait(180);
    await js("fill('.diff-pane select','A')");
    await wait(80);
    await js("fill('.diff-pane select','B')");
    await check("!q('.diff-pane .btn-orca-teal')", 'no adoption during transition');
    await wait(800);
    await check(
      "q('.diff-file-banner code').textContent==='src/B.ts'&&!!q('.diff-pane .btn-orca-teal')",
      'late A diff discarded'
    );
    await js("q('.diff-row').focus();key('Enter')");
    await wait(100);
    await check("!!q('.inline-comment-editor input')", 'keyboard line comment');
    await js("fill('.inline-comment-editor input','输入法');key('Enter',{isComposing:true})");
    await wait(100);
    await check("!!q('.inline-comment-editor')", 'IME Enter keeps editor open');
    await js("tab('文件')");
    await check("all('.tree-file').length===2", 'tree');
    await js("q('.tree-file').click()");
    await wait(40);
    await check("q('.file-reader button').disabled", 'copy disabled during read');
    await js("all('.tree-file')[1].click()");
    await wait(820);
    await check("q('.ln-code').textContent==='b.ts content'", 'late A read discarded');
    await js("tab('终端')");
    await wait(100);
    const logs = (start, end) => {
      for (let i = start; i <= end; i++)
        push('task_log', {
          id: String(i),
          taskId: task.id,
          laneId: null,
          stream: 'stdout',
          text: 'line ' + i,
          timestamp: new Date().toISOString()
        });
    };
    logs(1, 400);
    await check("all('.term-line').length===400", '400 log rows');
    logs(401, 405);
    await wait(250);
    await check(
      "q('.terminal-scroll').scrollHeight-q('.terminal-scroll').clientHeight-q('.terminal-scroll').scrollTop<8",
      'follow at cap'
    );
    await js("q('.terminal-scroll').scrollTop=0");
    await wait(160);
    logs(406, 411);
    await wait(200);
    await check(
      "q('.terminal-scroll').scrollTop<120&&q('.terminal-pane').innerText.includes('新输出')",
      'preserve scrolled position'
    );
    await js(
      "window.openerButton=all('button').find(b=>b.getClientRects().length&&b.getAttribute('aria-label')==='高级新建任务');openerButton.focus();openerButton.click()"
    );
    await check("document.activeElement===q('.orca-modal input')", 'dialog focus');
    await js("q('.ns-compat summary').click();q('.ns-compat button').click()" );
    await wait(150);
    await js("q('.orca-modal .effort-ctrl').click()");
    await wait(90);
    await check("q('.effort-menu')?.contains(document.activeElement)", 'effort focus');
    await js("key('Escape')");
    await check("!q('.effort-menu')&&!!q('.orca-modal')", 'escape only closes popup');
    await js("key('Escape')");
    await check("!q('.orca-modal')&&document.activeElement===openerButton", 'dialog restores focus');
    await js('openerButton.click()');
    await wait(100);
    await js("q('.orca-modal .model-trigger').click()");
    await wait(120);
    await check("q('.model-menu')?.contains(document.activeElement)", 'model menu focus');
    await js("all('.model-item').find(b=>/6.2/i.test(b.innerText)).click()");
    await wait(100);
    await js("click('.topo-card','协作开发')");
    await wait(120);
    await js(
      "window.meeting=()=>all('.team-box label').find(l=>l.innerText.includes('开工前自动讨论')).querySelector('input');meeting().click()"
    );
    await wait(120);
    await js(
      "window.fish=()=>all('.member-row').find(b=>b.innerText.includes('大肥鱼')).querySelector('input');fish().click()"
    );
    await wait(120);
    await js('fish().click()');
    await wait(100);
    await check('!meeting().checked', 'roster does not re-enable meeting');
    await js(
      "fill('#ns-custom-body input[type=text]','新项目');fill('.orca-modal input.mono','C:\\\\sample');fill('.orca-modal .rich-input textarea','需求');fill('.orca-modal textarea.mono','demo.ts');window.lead=all('.team-box select').filter(s=>s.closest('label')?.innerText.includes('负责人'))[0].value;key('Enter',{ctrlKey:true})"
    );
    await wait(200);
    await js("key('Escape')");
    await check("!!q('.orca-modal')", 'cannot close while submitting');
    await wait(650);
    const {posts,payload}=submissions;
    if (
      Number(posts) !== 1 || !payload ||
      payload.team.planner !== (await js('lead')) ||
      payload.team.reviewer !== payload.team.planner ||
      payload.team.meeting ||
      payload.team.planner !== 'gpt-6.2-sol'
    )
      throw Error('roles ' + JSON.stringify(payload?.team));
    await log('PASS Ctrl+Enter sends exactly one consistent team payload');
    await check("q('.orca-modal').scrollWidth<=q('.orca-modal').clientWidth", 'narrow form fits');
    await js(
      "q('.orca-modal textarea').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));q('.orca-modal-backdrop').click()"
    );
    await check("!!q('.orca-modal')", 'drag out of dialog preserves draft');
  } catch (e) {
    await log('FAIL ' + e.message);
  } finally {
    app.exit(out.some((s) => s.startsWith('FAIL')) ? 1 : 0);
  }
})().catch(async (e) => {
  await log('FAIL ' + e.message);
  app.exit(1);
});
