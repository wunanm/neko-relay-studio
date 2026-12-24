'use strict';
const $=selector=>document.querySelector(selector);
const labels={planning:'规划中',queued:'排队中',awaiting_approval:'待确认计划',awaiting_merge_approval:'待确认交付',
  awaiting_selection:'待选稿',awaiting_test:'待测试',pending:'等待中',reserved:'已分配',running:'执行中',testing:'测试中',
  verifying:'验收中',completed:'已完成',succeeded:'已完成',received:'已收到回复，内容待核对',passed:'通过',failed:'失败',blocked:'已阻塞',paused:'已暂停',
  rejected:'已结束，未采纳',needs_revision:'待修改',reconnecting:'等待恢复',cancelling:'取消中',cancelled:'已取消',skipped:'跳过'};
const label=s=>labels[s]||s;
const names={dsh:'大肥鱼',codex:'Codex','neko:gemini-4-neon-medium':'氖猫猫','neko:gemini-4-carbon-medium':'碳猫猫',
  'neko:gemini-4-hydrogen-medium':'氢猫猫'};
for(const [stem,title] of Object.entries({'4-carbon':'碳猫猫','4-neon':'氖猫猫','4-hydrogen':'氢猫猫',helium:'氦猫猫'}))
  for(const [level,label] of Object.entries({low:'低',medium:'中',high:'高',xhigh:'超高'}))
    names['neko:gemini-'+stem+'-'+level]=title+' · '+label;
const member=id=>names[id]||id||'等待分配';
const time=value=>value?new Date(value).toLocaleTimeString('zh-CN',{hour12:false}):'';
const el=(tag,text='',cls='')=>{
  const node=document.createElement(tag);
  node.className=cls; node.textContent=text;
  return node;
};
const row=(...children)=>{const div=el('div','','row');div.append(...children);return div};
const fold=(title,body)=>{
  const details=el('details');details.append(el('summary',title),el('p',body));return details;
};
const nonce=()=>Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16).padStart(8,'0')).join('');
const notes=[];
let generation=0;
let proof=sessionStorage.getItem('nekoProof'),view,busy=false,reading=false,toastTimer,unread=0;
let current='progress',connected=false,confirmAction,submission;
function toast(text){
  clearTimeout(toastTimer);$('#message').textContent=text;
  toastTimer=setTimeout(()=>$('#message').textContent='',2800);
}
/** @returns {NodeListOf<HTMLButtonElement>} */
const buttons=selector=>document.querySelectorAll(selector);
function tab(page){
  current=page;
  for(const button of buttons('nav button')){
    const active=page===button.dataset.page;
    if(active)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');
    $('#'+button.dataset.page).hidden=!active;
  }
  window.scrollTo(0,0);
}
for(const button of buttons('nav button'))button.onclick=()=>tab(button.dataset.page);
function notice(text){
  notes.unshift(time(Date.now())+'　'+text);
  if(notes.length>30)notes.pop();
  $('#notes').replaceChildren(...notes.map(n=>el('p',n)));
  if(!$('#inbox').open)$('#alerts').textContent='通知 '+(++unread);
  toast(text);
  if(document.hidden&&window.Notification?.permission==='granted'){
    try{new Notification('Neko · 任务更新',{body:text})}catch{/* In-page notifications remain available. */}
  }
}
$('#alerts').onclick=()=>{
  unread=0;$('#alerts').textContent='通知';$('#inbox').showModal();
};
$('#back').onclick=()=>$('#inbox').close();
$('#notify').hidden=!window.Notification||Notification.permission!=='default';
$('#notify').onclick=async()=>{
  try{await Notification.requestPermission()}catch{}
  $('#notify').hidden=true;
  $('#notes').prepend(el('p',Notification.permission==='granted'?'已允许浏览器通知。':'本次使用页面内通知。'));
};
function showLogin(message){
  ++generation;reading=false;unread=0;
  $('#alerts').textContent='通知';$('#offline').hidden=true;
  proof=null;view=null;submission=null;confirmAction=null;connected=false;notes.length=0;
  sessionStorage.removeItem('nekoProof');
  for(const d of document.querySelectorAll('dialog'))d.close();
  for(const q of ['#progress','#approval','#diff','#result','#notes','#tasks','#mode','#hint','#permission','#check','#message','#confirm h2','#confirm p','#expires'])$(q).replaceChildren();
  $('#order').reset();$('#pair').reset();
  $('#wait').hidden=$('#work').hidden=$('nav').hidden=$('#alerts').hidden=true;
  $('#login').hidden=false;
  $('#link').textContent='手机协作';$('#link').className='';
  tab('progress');
  // A rejected sync invalidates its own generation. Its finally block
  // will not re-enable the pairing form after an offline revocation.
  controls();
  if(message)toast(message);
}
async function post(url,body={}){
  if(!navigator.onLine)throw Error('设备离线，未提交。');
  const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Neko-Device':proof||''},
    body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  const result=await res.json();
  if(res.status===401)showLogin(result.error);
  if(!res.ok)throw Error(result.error);
  return result;
}
function ask(title,description,run){
  $('#confirm h2').textContent=title;
  $('#confirm p').textContent=description;
  confirmAction=run;$('#confirm').showModal();
}
$('#no').onclick=()=>{$('#confirm').close();confirmAction=null};
$('#confirm').addEventListener('close',()=>{
  if(!$('#confirm').open){
    confirmAction=null;
    $('#confirm h2').replaceChildren();
    $('#confirm p').replaceChildren();
  }
});
$('#yes').onclick=()=>{$('#confirm').close();confirmAction?.();confirmAction=null};
function controls(){
  for(const q of ['#pair button','#order button','#tasks','#leave','#cancel','#mode']){
    $(q).disabled=busy||reading&&!view||(!connected&&!!view);
  }
  for(const button of buttons('#approval button'))button.disabled=!connected||busy;
}
async function perform(url,body){
  if(busy||!navigator.onLine||(url!=='/pair'&&url!=='/leave'&&!connected))return;
  const token=++generation;reading=false;busy=true;controls();
  let next;
  try{
    const data=await post(url,body);
    if(token!==generation||!navigator.onLine)return;
    if(url==='/leave'){showLogin('已断开连接');return}
    if(url==='/pair'){
      proof=data.proof;sessionStorage.setItem('nekoProof',proof);
      $('#code').value='';
    }else{
      if(url!=='/approve'){$('textarea').value='';submission=null}
      next=data.id;tab('progress');
      toast(url==='/approve'?'已提交审批':'需求已提交，等待确认计划');
    }
  }catch(e){toast(e.message||'请求中断，请核对任务状态')}
  finally{
    busy=false;controls();
    if(proof&&navigator.onLine)await sync(next);
  }
}
$('#pair').onsubmit=e=>{e.preventDefault();void perform('/pair',{code:$('#code').value})};
$('#leave').onclick=()=>ask('断开此手机？','再次访问需要重新配对。',()=>perform('/leave'));
$('#forget').onclick=()=>showLogin('本机已退出，请在桌面撤销原设备');
$('#cancel').onclick=()=>perform('/leave');
$('#tasks').onchange=()=>{const id=$('#tasks').value;$('#tasks').value=view.task.id;void sync(id)};
function renderPlan(root,task){
  const steps=el('div');
  for(const node of task.nodes){
    const done=['succeeded','completed','passed'].includes(node.status);
    const step=el('div','','step'+(done?' done':node.status==='running'?' live':''));
    step.append(row(el('strong',member(node.member)),el('small',label(node.status))),el('p',node.goal));
    if(node.files?.length)step.append(el('small',node.files.join(' · ')));
    steps.append(step);
  }
  if(task.nodes.length)root.append(el('h2','成员分工'),steps);
}
function renderProgress(task){
  const root=$('#progress'),hero=el('div','','hero'),bar=el('progress');
  root.replaceChildren(hero);
  const total=task.nodes.length,done=task.nodes.filter(n=>['succeeded','completed','passed'].includes(n.status)).length;
  bar.max=total||1;if(total)bar.value=done;
  bar.setAttribute('aria-label','已完成步骤');
  hero.append(row(el('span','计划 v'+task.version),el('span',label(task.status),'badge'+(task.gate?' waiting':''))),
    el('h1',task.title),bar,row(el('span',total?done+' / '+total+' 步已完成':'生成计划中'),el('span',time(task.updatedAt)+' 更新')));
  root.append(fold('任务需求',task.command));
  renderPlan(root,task);
  const stats=el('div','','stats');
  task.usage.forEach((n,i)=>{
    const block=el('div');block.append(el('small',['输入','输出','缓存命中'][i]),el('strong',n==null?'—':n.toLocaleString('zh-CN')));
    stats.append(block);
  });
  root.append(el('h2','用量 · Token'),stats,el('small','调用 '+task.calls+' / '+task.maxCalls+' 次　·　— 表示未上报'));
  if(task.activity.length)root.append(el('h2','成员动态'));
  for(const a of task.activity){
    const log=el('div','','log');
    log.append(row(el('strong',member(a.member)),el('small',label(a.status)+' · '+time(a.at))));
    if(a.summary)log.append(el('p',a.summary));
    if(a.quota!=null)log.append(el('small','剩余额度 '+a.quota+'%'));
    root.append(log);
  }
  if(task.events.length)root.append(el('h2','最近进展'));
  for(const event of task.events.filter((e,i,a)=>!i||e.phone||a[i-1].status!==e.status)){
    root.append(row(el('p',(event.phone?'手机 · ':'')+label(event.status)),el('small',time(event.at))));
  }
}
function renderApproval(task,rights){
  const root=$('#approval'),gate=task.gate;
  $('[data-page=approval]').classList.toggle('pending',!!gate);
  root.replaceChildren(el('p','审批 · 计划 v'+task.version,'kicker'),el('h1',gate?label(task.status):'暂时没有待审批的事项'));
  if(!gate){root.append(el('p',task.title+' · '+label(task.status)));return}
  const plan=gate.gate==='plan';
  const action=plan?'确认执行':gate.write?'写入项目文件':'确认交付';
  const effect=plan?'按当前分工发送需求和相关文件，任务最多调用 '+task.maxCalls+' 次。':
    gate.write?'将候选写入项目。请先在 Diff 核对文件。':'确认当前文字结果并完成任务。';
  root.append(el('strong',task.title),el('p',task.command));
  if(gate.digest)root.append(el('small',(plan?'计划':'候选')+'摘要 · '+gate.digest.slice(0,12),'approval-digest'));
  if(plan)renderPlan(root,task);
  if(task.targets?.length)root.append(el('p','目标文件　'+task.targets.join('、')));
  if(task.references?.length)root.append(el('p','只读参考　'+task.references.join('、')));
  if(task.checks.length){
    const checks=el('div','','approval-checks');
    const names={delivery:'交付检查',node_test:'Node 测试',browser_test:'浏览器验收',build:'构建',project_test:'项目测试',python_test:'Python 测试',review:'独立审查'};
    for(const c of task.checks)checks.append(el('small',(names[c.name]||c.name)+' · '+label(c.status),c.status==='passed'?'ok':''));
    root.append(checks);
  }
  if(!plan&&!task.targets&&task.files.length)root.append(el('p',task.files[0].content));
  root.append(el('p',gate.reason||effect));
  if(rights.approve){
    const buttons=row();
    for(const decision of ['reject','approve']){
      const accept=decision==='approve';
      if(accept&&gate.reason)continue;
      const button=el('button',accept?action:task.status==='awaiting_merge_approval'?'结束且不采纳':'取消计划',accept?'primary':'');
      button.onclick=()=>ask(button.textContent+'？',task.title+' · v'+task.version+'\n'+(accept?effect:'任务将结束，不会写入项目。'),
        ()=>perform('/approve',{id:task.id,gate:gate.gate,version:task.version,digest:gate.digest,updatedAt:task.updatedAt,decision,nonce:nonce()}));
      buttons.append(button);
    }
    root.append(buttons);
  }
}
function hint(){
  $('#hint').textContent=$('#mode').value==='amend'?'保留原预算，重新生成待确认计划。上版保留在历史中。':
    '发送给 '+member(view.rights.member)+'，在同项目创建单人文字任务。确认计划后调用 1 次。';
}
$('#mode').onchange=hint;
function renderRequest(task,rights){
  const select=$('#mode'),before=select.value;
  select.replaceChildren();
  if(task.amend)select.add(new Option('补充当前任务要求','amend'));
  if(rights.member)select.add(new Option('新建文字任务','request'));
  if([...select.options].some(o=>o.value===before))select.value=before;
  $('#order').hidden=!select.length;
  $('#permission').textContent=rights.amend&&!task.amend?'当前阶段或剩余预算不支持补充要求。':
    !select.length?'此设备未获下达需求权限，可在桌面重新配对后授权。':'';
  if(select.length)hint();
  $('#result').replaceChildren();
  if(!task.targets&&task.files.length)$('#result').append(el('h2','当前答复'),el('p',task.files[0].content));
}
$('#order').onsubmit=e=>{
  e.preventDefault();
  const task=view.task,command=$('textarea').value.trim(),mode=$('#mode').value;
  if(!command||!mode)return;
  const key=[task.id,mode,command].join('|');
  if(submission?.key!==key)submission={key,nonce:nonce()};
  const body={nonce:submission.nonce,command,note:command,id:task.id,updatedAt:task.updatedAt};
  ask(mode==='amend'?'更新当前要求？':'新建文字任务？',$('#hint').textContent+'\n'+command,()=>perform('/'+mode,body));
};
function renderDiff(task){
  const root=$('#diff');
  root.replaceChildren(el('p','Diff · 计划 v'+task.version,'kicker'),el('h1','候选变更'));
  if(task.partial)root.append(el('p','内容较大，请在桌面查看完整版本。'));
  if(!task.files.length&&!task.partial)root.append(el('p','生成交付候选后，这里会显示变更。'));
  for(const {file,before,content} of task.files){
    const panel=el('details');
    panel.open=task.files.length===1;
    const a=before?before.split('\n'):[],b=content?content.split('\n'):[];
    let start=0,end=0;
    while(start<a.length&&start<b.length&&a[start]===b[start])start++;
    while(end<a.length-start&&end<b.length-start&&a.at(-end-1)===b.at(-end-1))end++;
    const old=a.slice(start,a.length-end),next=b.slice(start,b.length-end);
    panel.append(el('summary',file));
    if(!old.length&&!next.length)panel.append(el('p','无变化'));
    if(start)panel.append(el('small','前 '+start+' 行相同'));
    if(old.length)panel.append(el('pre',old.map(line=>'− '+line).join('\n'),'del'));
    if(next.length)panel.append(el('pre',next.map(line=>'+ '+line).join('\n'),'add'));
    if(end)panel.append(el('small','后 '+end+' 行相同'));
    root.append(panel);
  }
}
function render(next){
  const previous=view;
  view=next;
  const {task,tasks,rights}=next;
  $('#login').hidden=$('#wait').hidden=true;
  $('#work').hidden=$('nav').hidden=$('#alerts').hidden=false;
  $('#tasks').replaceChildren(...tasks.map(t=>new Option(t.title,t.id,false,t.id===task.id)));
  $('#picker').hidden=tasks.length<2;
  $('#expires').textContent='共享至 '+time(next.until);
  if(previous?.task.id!==task.id){$('textarea').value='';tab('progress')}
  if(previous&&previous.task.updatedAt!==task.updatedAt&&$('#confirm').open){
    $('#confirm').close();confirmAction=null;toast('任务已更新，请重新确认');
  }
  renderProgress(task);renderApproval(task,rights);renderRequest(task,rights);renderDiff(task);
  for(const t of tasks){
    const last=previous?.tasks.find(old=>old.id===t.id);
    if(last?.status!==t.status&&(last||!previous))notice(t.title+' · '+label(t.status));
  }
  if(!previous?.task)tab('progress');
}
async function sync(id=view?.task.id){
  if(!navigator.onLine||!proof||busy||reading&&!id)return;
  const token=++generation;
  reading=true;
  try{
    const next=await post('/sync',{id,revision:connected?view?.revision:undefined});
    if(token!==generation)return;
    connected=true;$('#offline').hidden=true;
    $('#link').textContent='● 已连接';$('#link').className='ok';
    if(next.check){
      $('#login').hidden=true;$('#wait').hidden=false;$('#check').textContent=next.check;
    }else if(!next.unchanged)render(next);
  }catch(e){
    if(token!==generation||!proof)return;
    connected=false;
    $('#offline').hidden=false;
    for(const q of ['#wait','#work','#alerts','nav','#login'])$(q).hidden=true;
    for(const d of document.querySelectorAll('dialog'))d.close();
    confirmAction=null;toast('');
    $('#link').textContent='连接中断 · 自动重试';$('#link').className='';

  }finally{if(token===generation){reading=false;controls()}}
}
function disconnect(){
  generation++;reading=false;connected=false;confirmAction=null;submission=null;
  for(const d of document.querySelectorAll('dialog'))d.close();
  for(const q of ['#wait','#work','#alerts','nav','#login'])$(q).hidden=true;
  $('#offline').hidden=false;$('#link').textContent='设备离线 · 禁止提交';$('#link').className='';controls();
}
window.addEventListener('offline',disconnect);
window.addEventListener('online',()=>{
  if(proof)void sync();
  else {$('#offline').hidden=true;$('#login').hidden=false;$('#link').textContent='请重新配对'}
});
if('serviceWorker' in navigator)navigator.serviceWorker.register('/phone.sw.js').catch(()=>{});
if(!navigator.onLine)disconnect();
const code=location.hash.slice(1);
if(code)history.replaceState(null,'','/');
if(proof){$('#login').hidden=true;void sync()}
else if(/^[0-9]{6}$/.test(code)){$('#code').value=code;void perform('/pair',{code})}
setInterval(()=>{if(proof&&!busy&&!reading)void sync()},2200);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!reading)void sync()});
