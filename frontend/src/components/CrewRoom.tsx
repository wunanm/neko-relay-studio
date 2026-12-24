import {useEffect,useRef,useState} from 'react';
import {ArrowLeft,ArrowUpRight,AtSign,ChevronRight,ClipboardCheck,FileDiff,MessagesSquare,
  PanelRight,Plus,RefreshCw,SendHorizontal,Wallet,X} from 'lucide-react';
import {core,coreLabel,nameOf,registerNames,type Agent} from '../services/core';
import {fetchJson} from '../services/api';
import {SpeakerAvatar,SceneArt} from './NekoIcons';
import {CardMessage,useChatCards} from './ChatCards';
import {ChatText} from './ChatText';
import type {CoreView} from './CoreDesk';
import {agentNames} from './CoreWorkbench';
import './CrewRoom.css';

type Message={id:string;peer:string;sender:string;target:string|null;kind:'ask'|'note'|'handoff'|'reply'|'notice';
  quote:string|null;thread:string|null;text:string;at:string;cards:number;unconfirmed?:boolean};
type Snapshot={taskId:string;messages:Message[];active:string|null};
type Day={usage:{date:string;day:{calls:number;micros:number;unknown:number}}};
type Props={view:CoreView;online:boolean;go:(where:'actions'|'report'|'ledger'|'plan'|'diff'|'result')=>void;
  draftTask:(text:string)=>void};
const label=(id:string)=>id==='user'?'你':id==='system'?'Neko':id==='claude'?'小克':nameOf(id);
const portrait=(id:string)=>id==='codex'?'gpt':id;
const shortTime=(at:string)=>new Date(at).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'});
const drafts=new Map<string,string>();

function Workstation({view,go,day,close}:{view:CoreView;go:Props['go'];day?:Day;close:()=>void}){
  const {task,ledger}=view,s=task.orchestration;
  const files=Object.keys(s.documents??{}),article=!s.project&&s.documents?.['result.md'];
  const approval=s.status==='awaiting_approval'||s.status==='awaiting_merge_approval';
  const amounts=ledger.filter(e=>e.phase!=='released');
  const missing=amounts.filter(e=>e.inputTokens==null||e.outputTokens==null).length;
  const tokens=amounts.reduce((n,e)=>n+(e.inputTokens??0)+(e.outputTokens??0),0);
  return <aside className="crew-station" aria-label="我的工位">
    <header><strong>我的工位</strong><button onClick={close} aria-label="收起工位"><X size={16}/></button></header>
    <section><h4><ClipboardCheck size={15}/> {approval?'待你确认':'任务进展'}</h4>
      <strong>{coreLabel(s.status)} · v{s.planVersion}</strong>
      {s.acceptance?.some(a=>a.status==='awaiting_human')&&<p>{s.status==='completed'?'已人工采用 · 未自动验证':s.status==='rejected'?'已结束，未采纳':'内容待人工核对'}</p>}
      {approval&&<button className="crew-cta" onClick={()=>go('actions')}>{s.status==='awaiting_approval'?'核对执行计划':'核对交付与审批'}<ArrowUpRight size={15}/></button>}
      <button onClick={()=>go('report')}>查看验收证据 <ChevronRight size={14}/></button>
    </section>
    <section><h4><FileDiff size={15}/> 最新交付</h4>
      {article?<><p className="crew-excerpt">{article}</p><button onClick={()=>go('result')}>阅读全文 <ChevronRight size={14}/></button></>:
        files.length?<><p>{files.length} 个文件</p>{files.slice(0,4).map(file=><div key={file} title={file}>{file}</div>)}
          <button onClick={()=>go('diff')}>查看 Diff <ChevronRight size={14}/></button></>:<p>交付后在这里查看成果</p>}
    </section>
    <section><h4><Wallet size={15}/> 调用账本</h4>
      {day&&<p title={day.usage.date+' UTC'}>今日全局 {day.usage.day.calls} 次 · 金额未知 {day.usage.day.unknown} 笔</p>}
      <p>本任务含咨询 · {amounts.length} 次</p>
      <strong>已知 {tokens.toLocaleString()} Token</strong>{missing>0&&<p>另有 {missing} 笔用量待核对</p>}
      {!!ledger.length&&<button onClick={()=>go('ledger')}>查看明细 <ChevronRight size={14}/></button>}
    </section>
  </aside>;
}

export default function CrewRoom({view,online,go,draftTask}:Props){
  const {task}=view,s=task.orchestration,id=task.id;
  const route='/api/orchestration/tasks/'+encodeURIComponent(id)+'/room';
  const cards=useChatCards(online);
  const [room,setRoom]=useState<Snapshot>(),[members,setMembers]=useState<Agent[]>([]);
  const [day,setDay]=useState<Day>(),[error,alert]=useState(''),[checking,check]=useState(false);
  const [peer,setPeer]=useState(''),[mention,setMention]=useState(''),[thread,topic]=useState('');
  const [quote,refer]=useState<Message>(),[handoff,pass]=useState(false),[attach,include]=useState(false);
  const [sending,wait]=useState(''),[query,search]=useState(''),[station,show]=useState(false);
  const [chooser,pick]=useState(false);
  const box=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(station){
      box.current?.querySelector<HTMLButtonElement>('.crew-station header button')?.focus();
    }
  },[station]);
  function collapseStation(){
    show(false);
    box.current?.querySelector<HTMLButtonElement>('.crew-drawer')?.focus();
  }
  const [,repaint]=useState(0);
  const input=useRef<HTMLTextAreaElement>(null),stream=useRef<HTMLDivElement>(null);
  const version=useRef(0),lock=useRef(false);
  const draftId=JSON.stringify([id,peer,thread]);
  const text=drafts.get(draftId)??'';
  const edit=(value:string)=>{
    if(value)drafts.set(draftId,value.slice(0,4000));else drafts.delete(draftId);
    repaint(n=>n+1);
  };
  const rows=room?.messages??[],byId=new Map(rows.map(m=>[m.id,m]));
  const target=peer||mention,recipient=members.find(a=>a.agentId===target);
  const active=room?.active||sending;
  const root=byId.get(thread);
  const repliesByRoot=new Map<string,number>();
  for(const m of rows)if(m.thread)repliesByRoot.set(m.thread,1+(repliesByRoot.get(m.thread)??0));
  const visible=rows.filter(m=>m.peer===peer&&(query?m.text.toLowerCase().includes(query.toLowerCase()):(m.thread??'')===thread));
  const assigned=agentNames(s);
  const participants=[...new Set([...assigned,...rows.flatMap(m=>m.target?[m.target]:[])])];
  const nodes=s.plan?.nodes??[],done=nodes.filter(n=>s.nodeStates[n.id]?.status==='succeeded').length;
  const pending=['awaiting_approval','awaiting_merge_approval'].includes(s.status);
  const refreshDay=()=>fetchJson<Day>('/api/orchestration/budgets').then(setDay).catch(()=>setDay(undefined));
  async function refresh(probe=false){
    const ticket=++version.current;
    check(true);alert('');
    try{
      const [data,list]=await Promise.all([fetchJson<Snapshot>(route),core.registry(probe)]);
      if(ticket!==version.current)return;
      registerNames(list.agents);
      setMembers(list.agents.filter(a=>a.chatDriver));
      setRoom(data);
      if(!probe&&list.agents.some(a=>a.health?.status==='checking')){
        const fresh=await core.registry(true);
        if(ticket===version.current)setMembers(fresh.agents.filter(a=>a.chatDriver));
      }
    }catch(e){if(ticket===version.current)alert((e as Error).message)}
    finally{if(ticket===version.current)check(false)}
  }
  useEffect(()=>{if(online)void refresh();return ()=>{version.current++}},[online,id]);
  useEffect(()=>{if(online)void refreshDay()},[online,view.ledger]);
  useEffect(()=>{
    if(!room?.active||sending||!online)return;
    const timer=setTimeout(()=>{void refresh();view.refreshLedger?.()},1500);
    return ()=>clearTimeout(timer);
  },[room,sending,online]);
  useEffect(()=>{
    if(stream.current&&!query)stream.current.scrollTop=stream.current.scrollHeight;
  },[peer,thread,rows.length,active,query]);
  function openWorkstation(){
    const desktop=!!stream.current&&stream.current.closest('.crew')!.clientWidth>750;
    if(desktop){
      const station=stream.current?.closest('.crew')?.querySelector<HTMLElement>('.crew-station');
      station?.scrollTo({top:0});
      station?.querySelector<HTMLElement>('section button')?.focus();
    }else show(true);
  }
  function clearQuote(){refer(undefined);pass(false)}
  function changeChannel(next:string,root=''){
    setPeer(next);topic(root);setMention('');search('');clearQuote();include(false);pick(false);alert('');
    input.current?.focus();
  }
  function respond(m:Message,forward=false){
    if(query){search('');topic(m.thread??'')}
    refer(m);pass(forward);setMention(!forward&&m.kind==='reply'?m.sender:'');include(false);
    if(forward)pick(true);
    input.current?.focus();
  }
  function at(member:string){
    setMention(member);pick(false);include(false);input.current?.focus();
  }
  async function send(){
    if(!online||!text.trim()||active||lock.current||!room||query||checking)return;
    if((target&&!recipient?.dispatchable)||(handoff&&(!recipient||target===quote?.sender)))return;
    const key=crypto.randomUUID();
    lock.current=true;wait(key);alert('');pick(false);
    try{
      const data=await fetchJson<Snapshot>(route,{method:'POST',body:JSON.stringify({
        key,peer,target:target||null,modelId:recipient?.modelId,message:text.trim(),thread:thread||null,quote:quote?.id??null,
        handoff,cards,context:!!target&&attach,contextAt:task.updatedAt
      })},195000);
      setRoom(data);edit('');clearQuote();include(false);setMention('');
    }catch(e){
      try{
        const latest=await fetchJson<Snapshot>(route);setRoom(latest);
        if(latest.messages.some(m=>m.id===key)){edit('');clearQuote();setMention('');include(false)}
      }catch{}
      alert((e as Error).message+' · 请核对记录，未自动重发。');
    }finally{lock.current=false;wait('');view.refreshLedger?.()}
  }
  async function cancel(){
    try{await fetchJson(route,{method:'POST',body:JSON.stringify({key:active,action:'cancel'})})}
    catch(e){alert((e as Error).message)}
  }
  const archive=!!window.desktopAPI?.isDesktop;
  return <div ref={box} className="crew" data-drawer={station} onKeyDown={e=>{
    if(e.key==='Escape'){if(chooser)pick(false);else if(station)collapseStation();else clearQuote()}
  }}>
    <div className="crew-layout"><section className="crew-chat" aria-label="工友群">
      <header>
        <select aria-label="切换群聊或私聊" disabled={!!active} value={peer} onChange={e=>changeChannel(e.target.value)}>
          <option value="">工友群</option>
          {[...new Set([...(archive?[]:members.map(a=>a.agentId)),...rows.map(m=>m.peer).filter(Boolean)])].map(who=>
            <option key={who} value={who}>私聊 · {label(who)}</option>)}
        </select>
        <input type="search" aria-label="搜索当前会话" placeholder="搜索消息" value={query} disabled={!!active} onChange={e=>search(e.target.value)}/>
        <button aria-label="刷新成员和消息" title="刷新成员和消息" disabled={checking||!!active||!online} onClick={()=>{void refresh(true);view.refreshLedger?.()}}><RefreshCw size={14}/></button>
        <button className="crew-drawer" aria-expanded={station} onClick={()=>show(!station)}><PanelRight size={14}/>{pending?'待确认':'工位'}</button>
      </header>
      <button className="crew-progress" onClick={openWorkstation} aria-label="展开任务工位">
        <div><strong>{task.title}</strong><span>{coreLabel(s.status)} · v{s.planVersion}</span></div>
        {nodes.length>0&&<div><progress value={done} max={nodes.length}/><small>{done} / {nodes.length} 步</small></div>}
      </button>
      {root&&<div className="crew-thread"><button disabled={!!active} onClick={()=>changeChannel(peer)}><ArrowLeft size={14}/> 返回</button>
        <span>话题 · {label(root.sender)}　{root.text}</span></div>}
      <div className="crew-stream" ref={stream} role="log" aria-label="协作消息">
        {!visible.length&&!active&&<div className="crew-empty">
          {!query&&!root&&<SceneArt scene="welcome" />}
          <strong>{query?'没有匹配的消息':!room?'正在读取会话…':root?'开始这个话题':peer?'和 '+label(peer)+' 私聊':'和工友一起解决问题'}</strong>
          <p>{archive?'这里保留升级前的记录。点击回到会话继续讨论。':query?'试试其他关键词':peer?'私聊只带当前会话的有限历史。':root?'本话题的回复不会刷到主群。':'直接留言，或 @ 一位成员请教。其他成员不会被唤醒。'}</p>
          {!archive&&!peer&&!query&&!root&&<div>{members.filter(m=>m.dispatchable).sort((a,b)=>Number(assigned.includes(b.agentId))-Number(assigned.includes(a.agentId))).slice(0,4).map(m=>
            <button key={m.agentId} onClick={()=>at(m.agentId)}><SpeakerAvatar size={32} speaker={portrait(m.agentId)} interactive={false}/>{label(m.agentId)}</button>)}</div>}
        </div>}
        {visible.map(m=>{
          const own=m.sender==='user',ref=m.quote&&byId.get(m.quote);
          const replies=repliesByRoot.get(m.id)??0;
          const help=m.kind==='reply'&&!peer&&m.text.match(/(?:^|\n)请教[：:]\s*([^\n]+)/)?.[1];
          return <article key={m.id} className={'crew-message'+(own?' own':'')}>
            {!own&&<SpeakerAvatar size={34} speaker={portrait(m.sender)} interactive={false}/>}
            <div><header>{label(m.sender)} {m.target&&<b>{m.kind==='handoff'?'交接给 ':''}@{label(m.target)}</b>}<time>{shortTime(m.at)}</time></header>
              <div className="crew-bubble">
                {ref&&m.kind!=='reply'&&<blockquote>{label(ref.sender)} · {ref.text.slice(0,160)}</blockquote>}
                {m.kind==='reply'?<CardMessage text={m.text} enabled={cards&&!!m.cards} scope={m.id} busy={!!active} onDraft={edit}/>:<ChatText text={m.text}/>}
                {m.unconfirmed&&<small>上次调用未收到回执，请核对账本。不会自动重发。</small>}
              </div>
              {m.kind!=='notice'&&<footer>
                {!archive&&<button disabled={!!active} onClick={()=>respond(m)}>引用</button>}
                {!m.thread&&<button disabled={!!active} onClick={()=>changeChannel(peer,m.id)}><MessagesSquare size={12}/>{replies?replies+' 条回复':'开话题'}</button>}
                {query&&m.thread&&<button disabled={!!active} onClick={()=>changeChannel(peer,m.thread!)}>回到话题</button>}
                {!archive&&!peer&&m.kind==='reply'&&<button disabled={!!active} onClick={()=>{respond(m,true);if(!text&&!query)edit(help||'请接手核对这条回复，给出依据和下一步建议。')}}>{help?'帮忙请教':'交接'}</button>}
                <button disabled={!!active} onClick={()=>draftTask(m.text)} title="填入新建任务草稿，确认后才会执行"><Plus size={12}/>转任务草稿</button>
              </footer>}
            </div>
          </article>;
        })}
        {sending&&!byId.get(sending)&&<article className="crew-message own"><div><header>你 {target&&'@'+label(target)}</header><div className="crew-bubble"><ChatText text={text}/></div></div></article>}
        {active&&<p className="crew-busy"  role="status">{label(byId.get(active)?.target||target||'system')} 正在回复…</p>}
      </div>
      {archive?<p>旧版会话 · 只读</p>:<div className="crew-compose">
        {error&&<div role="alert">{error}</div>}
        {quote&&<div className="crew-thread"><span>{handoff?'交接':'引用'} · {label(quote.sender)} · {quote.text}</span><button aria-label="取消引用" disabled={!!active} onClick={clearQuote}><X size={14}/></button></div>}
        {chooser&&!peer&&<section className="crew-picker" aria-label="点名成员">
          <header>选择一位工友 <button aria-label="关闭点名" onClick={()=>pick(false)}><X size={14}/></button></header>
          {!members.length&&<p>{checking?'正在检查…':'尚无可咨询成员，请先在接入中心配置。'}</p>}
          {members.map(m=><button key={m.agentId} disabled={!m.dispatchable||(handoff&&m.agentId===quote?.sender)} onClick={()=>at(m.agentId)}>
            <SpeakerAvatar size={27} speaker={portrait(m.agentId)} interactive={false}/>
            <span>{label(m.agentId)}<small>{m.modelId}</small></span>
            <small>{!m.dispatchable?m.health?.status==='checking'?'检查中':'暂不可用':participants.includes(m.agentId)?'已参与':'邀请'}</small>
          </button>)}
        </section>}
        <div className="crew-tools">
          {!peer&&<button aria-expanded={chooser} disabled={!!active} onClick={()=>pick(!chooser)}><AtSign size={15}/>{mention?label(mention):'点名'}</button>}
          {mention&&!handoff&&<button aria-label="取消点名" disabled={!!active} onClick={()=>at('')}><X size={14}/></button>}
          {target?<label><input type="checkbox" checked={attach} disabled={!!active} onChange={e=>include(e.target.checked)}/> 附需求和 {task.collaborationRecords?.length??0} 条协作记录</label>:
            <small>{handoff?'请选择接手成员':'只在本机保存 · 不调用模型'}</small>}
        </div>
        <textarea ref={input} aria-label="输入工友消息" rows={2} maxLength={4000} disabled={!!active}
          placeholder={query?'清空搜索后回复':peer?'输入私聊消息…':'输入留言，按 @ 选择工友…'} value={text}
          onChange={e=>{if(!peer&&/(^|\s)@$/.test(e.target.value)&&!(e.nativeEvent as InputEvent).isComposing){pick(true);edit(e.target.value.slice(0,-1))}else edit(e.target.value)}}
          onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229&&!chooser){e.preventDefault();void send()}}}/>
        <footer>
          <small>{!online?'离线 · 暂停发送':query?'清空搜索后发送':target?
            (recipient?.dispatchable?recipient.modelId+' · '+(thread?'本话题最多 3000 字':peer?'私聊最多 3000 字':quote?'引用前 1200 字':'不带群历史')+' · 单独计费':'暂不可用，请检查成员接入'):'Enter 发送 · Shift+Enter 换行'}</small>
          {active?<button onClick={cancel}>停止回复</button>:<button className="crew-cta"
            disabled={!online||!room||checking||!!query||!text.trim()||!!target&&!recipient?.dispatchable||handoff&&!target} onClick={send}>
            <SendHorizontal size={14}/>{handoff?'确认交接':target?'发送':'留言'}</button>}
        </footer>
      </div>}
    </section>
    <Workstation view={view} go={go} day={day} close={collapseStation}/>
    </div>
  </div>;
}
