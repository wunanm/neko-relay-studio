import './Revision.css';
import {ask} from './interaction';
import {ScopeReview} from './ScopeReview';
import {GitDelivery} from './GitDelivery';
import {collect,laneKey,recent,snapshotPump,type Lanes} from '../services/observation';
import {memberName,strength,modelName} from '../channels/api';
import type {TerminalPacket} from '../services/core';
import {LiveBoard,type Camera} from './LiveBoard';
import type {Jump} from '../services/observe';
import {MergePanel} from './MergePanel';
import {TaskSection,TaskLinks} from './TaskSections';
import {TaskMemory} from './ProjectMemory';
import {EnvironmentPanel} from './EnvironmentPanel';
import {EngineeringReport} from './EngineeringReport';
import {dutyLabel} from './TeamSetup';
import { lazy, Suspense, useCallback, useMemo, useEffect, useRef, useState } from 'react';
import { Check, Copy, FolderOpen, Pause, Play, RefreshCw, Square } from 'lucide-react';
import { core, workQueue, reasons, registerNames, nameOf, taskSummary, type Summary, coreLabel as label, type Entry, type Task, type GeneratedCase } from '../services/core';
import { SpeakerAvatar } from './NekoIcons';
import './CoreDesk.css';

const AdaptivePanel = lazy(() => import('./AdaptivePanel'));
const UsageLedger = lazy(() => import('./UsageLedger'));
const RecoveryPanel = lazy(() => import('./RecoveryPanel'));
const BrowserEvidence = lazy(() => import('./BrowserEvidence'));

const note = (e: unknown) => e instanceof Error ? e.message : '请求失败';

function HandoffNote({ item }: { item: NonNullable<Task['orchestration']['handoffs']>[string] }) {
  const reason = ({
    CHATGPT_LOGIN_REQUIRED: '订阅需要登录', NEKO_LOGIN_REQUIRED: '猫猫需要登录',
    QUOTA_EXHAUSTED: '订阅额度已用完', CODEX_NOT_READY: '连接未建立',
    PINNED_MEMBER_UNAVAILABLE: '成员暂不可用'
  } as Record<string, string>)[item.reason] ?? (reasons[item.reason] ?? item.reason).replace(/。$/, '');
  return <small className="core-handoff">{nameOf(item.from)} · {reason}，由 {nameOf(item.to)} 接手</small>;
}

function FilePreview({files,original,paths=Object.keys(files)}:{files:Record<string,string|null>;original?:Record<string,string>;paths?:string[]}){
  const [visible,show]=useState('');
  const rows=paths.map(file=>{
    const content=files[file],before=original?.[file];
    const kind=content===null?'删除':before==null?'新建':before===content?'未改动':'修改';
    return {file,before,content,kind};
  });
  return <div className="core-previews">
    {rows.length>4&&<p>{['新建','修改','删除','未改动'].map(kind=>kind+' '+rows.filter(row=>row.kind===kind).length).join(' · ')}</p>}
    {rows.map(({file,content,before,kind})=><details key={file} open={visible===file} onToggle={event=>{
      if(event.currentTarget.open)show(file);else show(current=>current===file?'':current);
    }}>
      <summary>{file} · {kind}</summary>
      {visible===file&&<>
        {before!=null&&before!==content&&<details><summary>查看原文件</summary><pre>{before}</pre></details>}
        {content!==null&&<pre>{content}</pre>}
      </>}
    </details>)}
  </div>
}
const pageActions: Record<string,string> = {
  click:'点击', fill:'填写', press:'按键', visible:'可见', hidden:'隐藏', text:'包含文字', checked:'勾选状态',
  value:'值', count:'数量', background:'背景色', color:'文字颜色', noOverlap:'不重叠'
};
function example(c: GeneratedCase) {
  if (c.kind === 'browser') {
    const steps = [...c.input, ...(c.expected as unknown[])] as [string,string,unknown][];
    return [`打开 ${c.file}`, ...steps.map(([kind, target, value]) =>
      [pageActions[kind], target, value == null ? '' : JSON.stringify(value)].join(' ').trim())].join(' → ');
  }
  if (c.kind === 'call' || c.kind === 'throws') {
    const [fn, ...args] = c.input;
    return String(fn) + '(' + args.map(a => JSON.stringify(a)).join(', ') + ') → ' +
      (c.kind === 'throws' ? '抛出 ' + c.expected : JSON.stringify(c.expected));
  }
  if (c.kind === 'json') return (c.input.join('.') || '整个文件') + ' → ' + JSON.stringify(c.expected);
  return (c.kind === 'contains' ? '应包含 ' : '不应包含 ') + JSON.stringify(c.expected);
}

function TestCases({ state }: { state: Task['orchestration'] }) {
  const suite = state.project?.suite;
  const criteria = state.planning?.acceptance;
  if (!criteria) return null;
  const results = new Map(state.testResult?.cases?.map(c => [c.id, c.status]));
  const passed = suite?.cases.filter(c => results.get(c.id) === 'passed').length;
  return <section className="core-criteria">
    <h3>{suite ? '生成的验收用例' : '交付核对项'}
      {suite && <small>{results.size ? `通过 ${passed} / ${suite.cases.length} 项` : `${suite.cases.length} 项测试`}</small>}
    </h3>
    <ol>{criteria.map((item, i) => {
      const cases = suite?.cases.filter(c => c.criterion === i + 1) ?? [];
      return <li key={i}>{item}
        {suite && !cases.length && <small> · 需人工核对</small>}
        {cases.map(c => <div key={c.id} className="core-case">
          <span>{c.title}<small> · {c.file}</small></span>
          <small data-result={results.get(c.id)}>{results.has(c.id) ? label(results.get(c.id)!) :
            state.repairs?.length ? '待复测' : '待测试'}</small>
          <code>{example(c)}</code>
        </div>)}
      </li>;
    })}</ol>
    {suite && <>
      {!suite.complete && <p>{state.testResult?.coveragePending?.length
        ? '未在双端验证加载，需人工确认 · '+state.testResult.coveragePending.join('、')
        : state.policy.automation?.autoDeliver&&suite.companions
          ? '自动写入还需桌面和手机实测加载全部配套资源，且视觉复核通过。'
          : '部分内容需要人工核对。测试通过后仍需确认交付。'}</p>}
      {suite.source && <details><summary>{state.planning?.discovery?'查看隔离验收用例':state.project?.python?'查看 Python 函数用例数据':'查看生成的 Node 测试代码'}</summary><pre>{state.planning?.discovery?JSON.stringify(suite.cases,null,2):suite.source}</pre></details>}
    </>}
    {state.project && state.planning?.generateTests && !suite &&
      <p>这份计划没有可自动运行的用例，请在交付前逐项核对。</p>}
  </section>;
}

export type CoreView = { refreshLedger?:()=>void; focusNode:(node:string)=>void; observation:"live"|"retry"|"sync"|"stale"; position:{log?:number;step?:string;chat?:number;terminal?:"watch"|"log"|"shell"|"history";historyCall?:string;focus?:string;splitShell?:boolean;shellTabs?:number[];activeShell?:number;request?:number}; amend:(note:string,maxCalls:number)=>Promise<void>; task: Task; ledger: Entry[]; member: string; selectMember: (name: string) => void; progress:(jump:Jump)=>React.ReactElement };
export function CoreDesk({ id, online, stream, updatedAt, onSync, render, onPreview }: {
  onPreview:()=>void;
  render: (view: CoreView) => React.ReactElement;
  id: string; online: boolean; stream:{ready:boolean;epoch:number}; updatedAt: string;
  onSync: (id: string, status: string, updatedAt: string, members?: Pick<Summary, 'author' | 'reviewer' | 'teamIds'>) => void;
}) {
  const [source, setTask] = useState<Task>();
  const [feed,setFeed]=useState<Lanes>(new Map());
  useEffect(()=>{
    let queue:Lanes=new Map(),timer=0;
    function receive(e:Event){
      const p=(e as CustomEvent<TerminalPacket>).detail;
      if(p?.taskId!==id||!p.row?.seq)return;
      queue=collect(queue,[p]);
      if(!timer)timer=window.setTimeout(()=>{
        const batch=queue;queue=new Map();timer=0;
        setFeed(previous=>{
          const merged=new Map(previous);
          for(const [key,rows] of batch){
            const next=recent([...(merged.get(key)??[]),...rows]);
            merged.delete(key);merged.set(key,next);
          }
          while(merged.size>32)merged.delete(merged.keys().next().value!);
          return merged;
        });
      },64);
    }
    window.addEventListener('neko:terminal',receive);
    return ()=>{clearTimeout(timer);window.removeEventListener('neko:terminal',receive)};
  },[id]);
  const current=useMemo(()=>{
    if(!source||!feed.size)return source;
    const s=source.orchestration;
    const invocations=s.invocations.map(c=>{
      if(c.status!=='running')return c;
      const entries=feed.get(laneKey(c.id,c.agentId,c.nodeId,c.native?.id));
      return entries?{...c,terminal:recent([...(c.terminal??[]),...entries])}:c;
    });
    return {...source,orchestration:{...s,invocations}};
  },[source,feed]);
  const [member, setMember] = useState('');
  const position=useRef<CoreView['position']>({});
  const scrollTop=useRef(0);
  const camera=useRef<Camera>({});
  const [boardKey,setBoardKey]=useState(0);
  const viewport=useRef<HTMLElement|null>(null);
  const restore=useCallback((el:HTMLElement|null)=>{viewport.current=el;if(el)el.scrollTop=scrollTop.current},[]);
  const [,syncPanel]=useState(0);
  function selectMember(id:string){
    syncPanel(v=>v+1);
    position.current.log=undefined;position.current.step=undefined;
    setMember(id);
  }
  const [ledger, setLedger] = useState<Entry[]>([]);
  const [stopReport,reportStops]=useState('');
  const [error, setError] = useState('');
  const [change,setChange]=useState('');
  const [shortApproval,toggleApproval]=useState(false);
  const [localOnly,setLocalOnly]=useState(false);
  const [editing,setEditing]=useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revision, reload] = useState(0);
  const refresh = () => reload(v => v + 1);
  const retry = useRef(new Map<string,string>());
  const state = current?.orchestration;
  const status = state?.status ?? '';
  useEffect(()=>toggleApproval(false),[current?.id,status]);
  useEffect(()=>{
    setCopied(false);
    if(!['completed','awaiting_merge_approval','awaiting_approval','rejected','blocked'].includes(status))return;
    scrollTop.current=0;
    if(viewport.current)viewport.current.scrollTop=0;
  },[status,state?.planVersion]);
  const nodes = state?.plan?.nodes ?? [];
  const assigned = nodes.map(n => state?.handoffs?.[n.id]?.to ?? state?.assignments?.[n.id] ?? n.selection?.pinned ?? state?.selection.candidates?.[0] ?? '');
  const queue = state?.planning?.team && workQueue(state);
  const upcoming = assigned.filter((_,i) => state?.nodeStates[nodes[i].id]?.status === 'pending');
  const fishVisual=state?.planning?.visualAgent==='dsh';
  const fishPlan = upcoming.includes('dsh')||fishVisual;
  const project = state?.project;
  const pinned=status==='awaiting_approval'&&!!current?.channelSeats?.length&&!project;
  const [confirmed,setConfirmed]=useState('');
  const approvalKey=JSON.stringify([id,status,state?.planHash,state?.subjectHash,current?.updatedAt]);
  const needsConsent=!!project?.fileOps?.length&&confirmed!==approvalKey;
  const [extraReview,setExtraReview]=useState<{scope:string;paths:string[]}>({scope:'',paths:[]});
  const extraPaths=extraReview.scope===approvalKey?extraReview.paths:[];
  const extras=project?.reviewedExtras??[];
  const needsExtras=extras.some(file=>!extraPaths.includes(file.path));
  const [reviewed,setReviewed]=useState<{scope:string;ids:string[]}>({scope:'',ids:[]});
  const batches=state?.planning?.batchReview&&state.documents?state.reviewBatches:undefined;
  const accepted=reviewed.scope===approvalKey?reviewed.ids:[];
  const needsBatches=status==='awaiting_merge_approval'&&!!state?.planning?.batchReview&&
    (!batches?.length||!batches.every(g=>accepted.includes(g.id)));
  const automation = state?.policy.automation;
  const webTest = state?.project?.suite?.cases.some(c => c.kind === 'browser');
  const repairs = state?.repairs ?? [];
  const fishWrites = nodes.some((n, i) => assigned[i] === 'dsh' && (n.writeScope.length || n.id === 'review'));
  const maxFish = fishVisual
    ? Math.min(state!.policy.budgets.maxCalls,upcoming.filter(a=>a==='dsh').length+1+2*((automation?.maxReworks??0)+(automation?.visualReserve??0)))
    : project?.engineering && fishPlan
    ? Math.max(1,state!.policy.budgets.maxCalls-state!.invocations.length-upcoming.filter(a=>a!=='dsh').length)
    : upcoming.filter(a => a === 'dsh').length +
    (automation && fishWrites ? automation.maxReworks + (automation.visualReserve??0) : state?.plan?.strategy === 'review_loop' ? 1 : 0);
  const grant = state?.grants.find(g => !g.revokedAt && Date.parse(g.expiresAt) > Date.now() && g.scope.providerId === 'bailian');
  const needsRevision = status === 'needs_revision';
  const reason = state?.blockedReason ?? state?.failureReason;
  const planner = state?.invocations.filter(c => c.kind === 'planner' || c.kind === 'plan_repair').at(-1);
  const participants = [...upcoming, ...Object.values(state?.standby ?? {}).flat()];
  const automatic = state?.planning;
  const pending = ['planning','queued','running','testing','verifying','cancelling','reconnecting'].includes(status);
  const recovering = status === 'reconnecting' || (status === 'blocked' &&
    (reason === 'EXTERNAL_OUTCOME_UNKNOWN' || reason === 'RECEIPT_CONFIRMED' || state?.checkpoint?.cause === 'network' || state?.checkpoint?.cause === 'busy')) ||
    (status === 'cancelling' && state?.invocations.some(c => c.status === 'unknown'));
  const recovered = state?.decisions?.some(d => d.kind === 'recovery'||d.kind==='flightReattached');
  const attached = new Set(state?.decisions?.filter(d=>d.kind==='flightReattached').map(d=>d.invocationId));
  const waiting = state?.invocations.filter(c=>attached.has(c.id)&&c.status==='running')??[];
  const conflict = !!(current?.writebackIssue || current?.workspaceError || current?.replan?.changed.length || reason === 'WORKSPACE_CHANGED');

  const [synced,setSynced]=useState(-1);
  const [readError,setReadError]=useState('');
  const observation=!online||!stream.ready?'retry':readError?'stale':synced!==stream.epoch?'sync':'live';
  const latest=useRef({stream,updatedAt});
  latest.current={stream,updatedAt};
  const pump=useRef<ReturnType<typeof snapshotPump>>();
  useEffect(()=>{
    if(!online)return;
    let disposed=false;
    const queue=snapshotPump(async()=>{
      const {stream:link,updatedAt:known}=latest.current;
      try{
        const [r,l]=await Promise.all([core.task(id),core.ledger(id)]);
        if(disposed||r.task.id!==id||latest.current.stream.epoch!==link.epoch)return;
        registerNames(r.task.orchestration.invocations);
        setTask(prev=>prev&&prev.updatedAt>r.task.updatedAt?prev:r.task);
        setLedger(l.ledger);
        setReadError('');
        if(link.ready&&latest.current.stream.ready)setSynced(link.epoch);
        if(r.task.updatedAt>known){
          const {author,reviewer,teamIds}=taskSummary(r.task);
          onSync(id,r.task.orchestration.status,r.task.updatedAt,{author,reviewer,teamIds});
        }
      }catch(e){
        if(!disposed&&latest.current.stream.epoch===link.epoch)setReadError(note(e));
      }
    });
    pump.current=queue;
    return ()=>{disposed=true;queue.stop();pump.current=undefined};
  },[id,online,onSync]);
  useEffect(()=>{pump.current?.request()},[id,online,updatedAt,revision,onSync,stream.epoch]);
  useEffect(()=>{
    if(!online||(!pending&&!readError&&stream.ready))return;
    const timer=window.setInterval(()=>pump.current?.request(),5000);
    return ()=>window.clearInterval(timer);
  },[online,pending,!!readError,stream.ready]);

  async function post(route: string, body: object) {
    const signature = JSON.stringify([route, body]);
    const key = retry.current.get(signature) ?? crypto.randomUUID();
    retry.current.set(signature, key);
    const response = await core.post(route, body, key);
    retry.current.delete(signature);
    return response.task;
  }
  async function perform(fn: () => Promise<Task>) {
    setBusy(true); setError('');
    try {
      const next = await fn();
      setTask(next);
    } catch (e) { setError(note(e)); }
    finally { setBusy(false); refresh(); }
  }
  const act = (action: string, body = {}) => perform(() => post('/' + id + '/' + action,
    { expectedUpdatedAt: current!.updatedAt, ...body }));
  async function projectAction(action:'approval'|'test'|'resolve'|'scope',fields:object){
    if(!window.desktopAPI?.project)throw Error('请在桌面端确认项目操作。');
    const response=await window.desktopAPI.project({action,id,body:{idempotencyKey:crypto.randomUUID(),...fields}}) as {task:Task};
    return response.task;
  }
  async function approve(accept: boolean) {
    const plan = status === 'awaiting_approval';
    let version = current!.updatedAt;
    if (plan && accept && fishPlan && !grant) {
      const [registry, links] = await Promise.all([core.registry(), core.connections()]);
      const fish = registry.agents.find(a => a.agentId === 'dsh');
      const connection = links.connections.find(c => c.connectionId === fish?.connectionId);
      if (!connection?.accountKey || !fish) throw Error('百炼连接不可用，请检查大肥鱼的凭据。');
      const updated = await post('/' + id + '/grants', {
        expectedUpdatedAt: version, providerId: 'bailian', kind: 'unknown_quota',
        connection: { connectionId: connection.connectionId, accountKey: connection.accountKey, configVersion: connection.configVersion },
        resourceKeys: [fish.modelId], reason: '用户在任务中确认本任务的百炼用量',
        limits: { maxCalls: maxFish, maxWallMs: state!.policy.budgets.maxWallMs },
        expiresAt: new Date(Date.now() + state!.policy.budgets.maxWallMs).toISOString()
      });
      version = updated.updatedAt;
    }
    if(accept&&needsBatches)throw Error('请逐批核对本轮交付的文件。');
    if(accept&&(project?.fileOps?.length||extras.length||(!plan&&batches?.length))){
      if(needsConsent||needsExtras)throw Error('请先核对文件操作与补充文件。');
      return projectAction('approval',{expectedUpdatedAt:version,decision:'approve',confirmFileOps:!!project?.fileOps?.length,
        ...(extras.length&&{reviewedExtras:extras.map(({path,hash})=>({path,hash}))}),
        ...(!plan&&batches?.length&&{reviewedBatches:batches.map(g=>g.id)}),
        ...(plan?{gate:'plan',planHash:state!.planHash,planVersion:state!.planVersion}:{gate:'merge',subjectHash:state!.subjectHash})});
    }
    if(plan&&accept&&(project?.live||state?.planning?.native))return projectAction('approval',{expectedUpdatedAt:version,decision:'approve',
      gate:'plan',planHash:state!.planHash,planVersion:state!.planVersion});
    return post('/' + id + '/approval', { expectedUpdatedAt: version, decision: accept ? 'approve' : 'reject',
      ...(plan ? { gate: 'plan', planHash: state!.planHash, planVersion: state!.planVersion }
        : { gate: 'merge', subjectHash: state!.subjectHash }) });
  }

  const canNarrow=status==="awaiting_merge_approval" && !!state && !state.project && state.workflow!=='independent_review' &&
    state.plan?.strategy!=='race' && !!state.plan?.nodes.some(n=>n.dependsOn.length) &&
    state.plan.nodes.every(n=>n.role!=='reviewer' && state.nodeStates[n.id]?.status==='succeeded');
  const rerun=state?.plan?.nodes.filter(n=>!localOnly||!canNarrow||!state.plan?.nodes.some(child=>child.dependsOn.includes(n.id)))??[];
  const nextCap=state?Math.max(state.policy.budgets.maxCalls,state.invocations.filter(c=>c.reason!=='INTENT_INTERRUPTED').length+rerun.length):0;
  const revisionEditor=(
    current&&state&&editing===current.updatedAt&&<div className="revision-form">
            <label>修改意见 · 保留原稿 v{state.planVersion}<textarea autoFocus value={change} maxLength={4000} rows={3} onChange={e=>setChange(e.target.value)} placeholder="告诉原成员要改哪里，哪些内容需要保留"/></label>
            {canNarrow&&<label><input type="checkbox" checked={localOnly} onChange={e=>setLocalOnly(e.target.checked)}/> 只改最终文本，沿用上游结果</label>}
            <p>重跑 {rerun.length} 步 · {rerun.map(n=>n.goal).join('、')}</p>
            <p>调用上限 {state.policy.budgets.maxCalls} → {nextCap} 次，保留费用上限。确认新计划后才会重新调用并计费。</p>
            <button disabled={busy} onClick={()=>setEditing('')}>取消修改</button>
            <button disabled={busy||!online||!change.trim()} onClick={()=>act('amend',{scope:localOnly&&canNarrow?'final':'all',subjectHash:state.subjectHash,note:change.trim(),maxCalls:nextCap})}>生成修订计划</button>
          </div>
  );
  const lastReview=state?.reviews?.at(-1);
  const oldTextCheck=!!state&&!project&&!state.reviews?.length&&state.evidence.some(e=>e.gateId==='delivery'&&e.status==='passed'&&e.kind!=='non_empty_check'&&e.validity==='valid');
  const progress = (jump:Jump) => <section data-task={id} className="core-desk" ref={restore} onScroll={e=>{scrollTop.current=e.currentTarget.scrollTop}} aria-label="任务详情">
    <div className="core-content">
      <div className="core-heading">
        <p className="core-folder"><FolderOpen size={14}/>{current?.workspacePath&&/[/\\]text-spaces[/\\]/.test(current.workspacePath)?'独立文本空间':current?.workspacePath}</p>
        {current&&<TaskLinks task={current}/>}
        <button title="刷新任务" onClick={() => { setError(''); refresh(); }}><RefreshCw size={15}/></button>
      </div>
      {!online && !current && <p role="alert">请先连接本地后端。已保存的协作任务会在重新连接后显示。</p>}
      {error && <p role="alert">{error}</p>}
      {!current && !error && online && <p>{readError||'正在读取任务…'}</p>}
      {current && state && <>
        {!!waiting.length&&<div className="core-flight" role="status">
          <RefreshCw size={15} aria-hidden/>
          <div><strong>{observation!=='live'?'上次接回的调用':status==='cancelling'?'正在等待停止确认':'已接回原调用'}</strong>
            <span>{waiting.map(c=>nameOf(c.agentId)+' · '+c.id.slice(-6)).join('、')}</span>
          </div>
          <small>{observation!=='live'?'连接恢复后核对状态':'等待原执行结果，未重新派单'}</small>
        </div>}
        {needsRevision&&state.plan&&!conflict&&<section className="text-result">
          <strong>{lastReview?.passed===false?'审查已完成 · 原稿未通过':'需要修改'}</strong>
          {lastReview?.reason && lastReview.reason.length>160 ?
            <details><summary>查看审查意见 · {lastReview.reason.length} 字符</summary><p>{lastReview.reason}</p></details> :
            <p>{lastReview?.reason||(reason&&reasons[reason])||'请核对下方验收记录，再给原成员修改意见。'}</p>}
          {editing!==current.updatedAt?<button disabled={busy||!online||state.invocations.some(c=>c.status==='unknown')} onClick={()=>{
            setChange('');setLocalOnly(false);setEditing(current.updatedAt)
          }}>请原成员修改</button>:revisionEditor}
          {editing!==current.updatedAt&&<small>保留原稿，确认新计划后重跑 {nodes.length} 步，调用上限 {state.policy.budgets.maxCalls} → {nextCap} 次。</small>}
        </section>}
        {['completed','awaiting_merge_approval','rejected','needs_revision'].includes(status)&&!project&&state.documents&&<section className="text-result">
          <small>{needsRevision?'退回原稿':status==='completed'?'已采用':status==='rejected'?'已结束，未采纳':state.acceptance?.some(a=>a.status==='awaiting_human')?'已收到回复 · 内容待核对':'待确认交付'} · v{state.planVersion}</small>
          {oldTextCheck&&<p>旧版交付检查记录 · 未找到独立审查，请自行核对内容。</p>}
          <h3>交付内容<button onClick={async () => {
            try { await navigator.clipboard.writeText(state.documents!['result.md']??''); setCopied(true); }
            catch { setError('复制失败，请手动选择文本。'); }
          }}><Copy size={14}/>{copied ? '已复制' : '复制'}</button></h3>
          <article>{state.documents['result.md']}</article>
          {state.replans?.map(r=>r.previous?.['result.md']&&<details key={r.fromVersion}><summary>查看原稿 v{r.fromVersion}</summary><article>{r.previous['result.md']}</article></details>)}
          {status==='awaiting_merge_approval'&&<button onClick={e=>e.currentTarget.closest('.core-content')?.querySelector<HTMLElement>('[data-step="actions"]')?.focus()}>采用或修改</button>}
        </section>}
        {status==='completed'&&project&&state.documents&&<section className="text-result">
          <strong>交付快照 · 已写入项目 · {Object.keys(state.documents).length} 个文件</strong>
          <p>{Object.keys(state.documents).slice(0,6).join(' · ')}</p>
          <button onClick={e=>e.currentTarget.closest('.core-content')?.querySelector<HTMLElement>('[data-step="report"]')?.focus()}>查看验收</button>
          {Object.keys(state.documents).some(f=>/\.html?$/i.test(f))&&<button onClick={onPreview}>打开工作区网页</button>}
        </section>}
        {(recovering || recovered || current.replan || state.replans?.length || state.revisionHistory?.length) ? <Suspense fallback={<p>读取恢复进度…</p>}>
          <RecoveryPanel task={current} disabled={busy || !online || !!current.writebackIssue} recover={body => act('recover', body)} replan={reviewer => act('replan', reviewer ? {reviewer} : {})}/>
        </Suspense> : null}
        {status==='failed'&&!current.replan&&reason&&<section className="core-automation">
          <strong>{reasons[reason]??reason}</strong>
          {reason==='OUTPUT_LIMIT'&&<p>新建任务时先指定一个文件或一段正文。原任务和已发生的费用会保留。</p>}
        </section>}
        {nodes.length>1 && !recovering && status!=='completed'&&<LiveBoard camera={camera.current} key={state.planVersion+'-'+boardKey} task={current} online={observation==='live'} jump={jump}/>}
        <h2>任务需求</h2>
        <div className="core-request">{current.command}</div>
        <TaskMemory key={current.id} task={current} online={online}/>
        {['completed','failed','needs_revision','blocked','cancelled'].includes(status)&&!!state.plan&&!!state.invocations.length&&<Suspense fallback={null}>
          <AdaptivePanel task={current} costs/>
        </Suspense>}
        {current.writebackIssue&&<div className="core-file-ops" role="alert">
          <strong>写回未完成，已暂停操作</strong>
          <p>{current.writebackIssue}</p>
          <p>请先备份外部改动，核对中断时的文件。恢复一致后重新打开 Neko，原授权和检查点会保留。</p>
        </div>}
        {state.decisions?.some(d=>d.kind==='writebackRecovery')&&
          <p role="status">已自动恢复中断的写回，沿用原验收版本，未重复调用成员。</p>}
        {current.workspaceError && <p role="alert">无法核对项目文件。{current.workspaceError}</p>}

        {automatic && <section className="core-plan-intro">
          <h3>智能编排{planner && <small>{nameOf(planner.agentId)} 规划</small>}</h3>
          {status === 'planning' && <p role="status">{automatic.repair ? '正在修正计划…' : planner ? '正在分析需求与分工…' : '正在核对可用成员和额度…'}</p>}
          {automatic.checks?.filter(a=>!a.ok||a.recheck).map(a=>
            <p key={a.agentId}>{nameOf(a.agentId)} · {a.ok?'额度复查通过':(a.recheck?'复查仍未通过 · ':'')+(reasons[a.reason??'']??a.reason)}</p>)}
          {state.handoffs?.planning && <HandoffNote item={state.handoffs.planning}/>}
          {automatic.team && <p>{automatic.team.mode==='fixed'?'指定成员':automatic.team.mode==='count'?'指定人数':'自动安排'} · {state.plan?new Set(nodes.map(n=>n.slot??n.id)).size:('最多 '+automatic.team.size)} 人 · 同时执行 {automatic.team.parallelism} 人
            {automatic.team.alternates.length>0&&' · 候补 '+automatic.team.alternates.map(nameOf).join('、')}</p>}
          {state.context && <details className="nt-context"><summary>项目上下文 · {state.context.refs.length} 份代码引用 · {state.context.attachments.length} 张图片 · {state.context.receipts.length} 份资料</summary>
            {state.context.refs.map(r=><details key={r.file}><summary>{r.file} · {r.full?'全文':'L'+r.line}</summary><pre>{r.text}</pre></details>)}
            {state.context.library&&<pre>{state.context.library}</pre>}
          </details>}
          {automatic.why && <p>{automatic.why}</p>}
          {automatic.repair && status !== 'planning' && <small>规划经过一次修正</small>}
        </section>}
        {automatic && state.plan && <Suspense fallback={null}><AdaptivePanel task={current}/></Suspense>}
        <div tabIndex={-1} data-step="plan"><TaskSection task={current} part="Plan">
        <div className={project || automatic ? 'core-steps' : 'core-members'}>{nodes.map((n, i) => <div className="core-member" key={n.id}>
          <SpeakerAvatar speaker={assigned[i]} interactive={false} size={36} working={state.nodeStates[n.id]?.status === 'running'}/>
          <span><small>{n.slot&&('步骤 '+(i+1)+' · ')}{project || automatic ? n.goal : i ? '独立审查' : '执行成员'}</small>
            <strong>{nameOf(assigned[i])}{n.duty&&' · '+dutyLabel(n.duty)}</strong>
            {n.duty && state.outputs?.[n.id]?.text && <details className="nt-context"><summary>查看步骤产出</summary><pre>{state.outputs[n.id].text}</pre></details>}
            {state.handoffs?.[n.id] && <HandoffNote item={state.handoffs[n.id]}/>}
            {automatic && <small className="core-selection">{(state.handoffs?.[n.id]?.reasons ??
              state.decisions?.filter(d => d.kind === 'selection' && d.nodeId === n.id).at(-1)?.reasons)?.join(' · ')}</small>}
            {status === 'awaiting_approval' && state.standby?.[n.id] &&
              <small>可接手 · {state.standby[n.id].map(nameOf).join('、')}</small>}
            {automatic && !!n.dependsOn.length && <small>依赖步骤 {n.dependsOn.map(dep => nodes.findIndex(a => a.id === dep) + 1).join('、')}</small>}
            {project && !!n.writeScope.length && <small>{n.writeScope.join(' · ')}</small>}
          </span>
          <small>{needsRevision && (n.id === 'review'||n.role==='reviewer') && state.reviews?.at(-1)?.passed === false
            ? '已审查 · 未通过' : queue?.waiting.includes(n) && pending ? '等待前置结果'
            : queue?.queued.includes(n) && pending ? '等待并发空位' : label(state.nodeStates[n.id]?.status)}</small>
        </div>)}</div>
        </TaskSection></div>
        <div tabIndex={-1} data-step="report"><TaskSection task={current} part="Report">
        {project?.shared&&<MergePanel key={state.mergePending?.id??id} state={state}
          disabled={busy||!online||!window.desktopAPI?.project||!!current.replan}
          resolve={choices=>perform(()=>projectAction('resolve',{expectedUpdatedAt:current.updatedAt,
            conflictId:state.mergePending?.id,choices}))}/>}
        {project?.engineering&&<EnvironmentPanel key={id+state.planVersion+state.environment?.checkedAt}
          initial={state.environment} paused={status==='paused'&&state.environment?.status==='blocked'}
          disabled={!online||busy} check={['awaiting_approval','paused'].includes(status)?()=>core.taskEnvironment(id):undefined}/>}
        {state.planning?.discovery&&<section aria-label="探索授权">
          <h3>隔离基线 · 已检索 {state.planning.discovery.visited} / {state.planning.discovery.total} 个文件</h3>
          <p>已提供 {state.planning.discovery.matched.length} 个片段。确认计划后允许按需读取基线内的 JS、TS 和 CSS 业务源码，修改仅限计划中的草稿。写回须再次确认。</p>
          <p>额外排除 · {state.planning.discovery.excluded.join('、')||'无'} · 隔离自测不开放系统、网络或外部模块。</p>
        </section>}
        {state.planning?.batchReview&&status==='awaiting_approval'&&<p>大改动分批审阅 · 每批最多 {state.planning.batchReview.paths} 个路径或 {state.planning.batchReview.kib} KiB，单个大文件独立成批。桌面逐批确认后统一写入。</p>}
        {state.planning?.subtasks&&<section aria-label="子任务授权">
          <strong>Codex 可派生子任务 · 最多 {state.planning.subtasks.max} 次 · 并行 {state.planning.subtasks.parallel}</strong>
          <p>{state.planning.subtasks.members.map(nameOf).join('、')} · 仅限一层，执行凭证最长 15 分钟。每个子任务计入调用预算和费用。{state.planning.subtasks.fileDrafts?'每次可向所选成员发送父步骤职责内的一个业务源文件（最多 6 KiB）用于生成提案。不能执行命令或直接写入，需由父步骤采纳并重新验收。':'仅返回文本建议，无项目文件和命令权限。'}</p>
        </section>}
        {project?.engineering&&<EngineeringReport state={state}/>}
        <TestCases state={state}/>
        {!automation && state.plan?.strategy === 'review_loop' && <p>允许退回修改并复审一次。</p>}
        {reason && reason!=='MERGE_CONFLICT' && !recovering && !current.replan && <p role="alert">{reasons[reason] ?? reason}{state.syntaxIssue && ' ' + state.syntaxIssue}</p>}
        {project && <>
          {status === 'awaiting_approval' && !!upcoming.length && <p>确认后，执行或接手该步骤的成员将收到相关文件和只读参考。文件内容会保存在本机任务记录中。</p>}
          {!!project.references.length && <p>只读参考 · {project.references.join(' · ')}</p>}
          {project.test && !project.suite && <p>本地测试 · {project.test}</p>}
          {webTest && status === 'awaiting_approval' &&
            <p>{state.planning?.visualAgent
              ? '按首图验收 · '+nameOf(state.planning.visualAgent)+' 将收到目标图与首个页面场景的桌面、手机截图。每轮对照计一次调用，发现差异会退回对应文件。'
              : '将用桌面和手机尺寸打开候选页面并实际操作。截图保存在本机，返工只发送问题摘要。'}</p>}
          {webTest && state.evidence.some(e => e.screenshots?.length) && <Suspense fallback={<p>读取页面验收记录…</p>}>
            <BrowserEvidence key={id} task={current}/>
          </Suspense>}
          {automation && <section className="core-automation" aria-label="自主验收">
            <h3>自主验收 <small>已返工 {repairs.length} / {automation.maxReworks+(automation.visualReserve??0)} 轮{automation.visualReserve && <>（含 {automation.visualReserve} 轮视觉专用）</>}</small></h3>
            {status === 'awaiting_approval' && <p>仅对可信项目开启。确认后会在本机运行测试与候选代码，并把失败摘要发给修复成员。</p>}
            <p>{conflict ? '写入已暂停。下方的验收结果只适用于原候选。' :
              status === 'completed' ? '已按通过验收的版本写入项目。' :
              automation.autoDeliver ? '验收通过后自动写入计划内文件。' : '验收通过后由你确认写入。'}</p>
            {!state.revisionHistory?.length && repairs.filter(r=>r.reason!=='build').map(r => <details key={r.round}>
              <summary>第 {r.round} 轮 · {({submission:'提交内容无效',project_scripts:'项目脚本未通过',build:'构建未通过',syntax:'语法错误',review:'审查退回',node_test:'测试失败',browser_test:'页面验收失败',visual:'视觉对比退回'})[r.reason]}
                {' → '}{r.nodeIds.map(id => nameOf(assigned[nodes.findIndex(n => n.id === id)])).join('、')}</summary>
              <p>{r.nodeIds.flatMap(id => nodes.find(n => n.id === id)?.writeScope ?? []).join(' · ')}</p>
              <pre>{r.feedback}</pre>
            </details>)}
            {status === 'testing' && <p role="status">{project.live?'正在运行项目验收，步骤记录见上方。':webTest ? '正在操作页面并截取桌面和手机画面…' : repairs.length ? '正在复测修订版…' : '正在运行本地测试…'}</p>}
            {status === 'running' && repairs.length > 0 && <p role="status">正在进行第 {repairs.length} 轮返工…</p>}
          </section>}
          {state.outputs?.contract?.text && <details><summary>接口约定</summary><article>{state.outputs.contract.text}</article></details>}
        </>}
        </TaskSection></div>
        {status === 'awaiting_selection' && <>
          <h3>对比候选方案</h3>
          <p>{automation?.autoDeliver ? '采纳后自动验收，通过后写入项目。' : '采纳后还会进入交付审核，当前不会修改项目。'}</p>
          {nodes.map((n, i) => {
            const candidate = state.outputs?.[n.id];
            if (!candidate) return null;
            return <article className="core-candidate" key={n.id}>
              <strong>{nameOf(assigned[i])} · {n.goal}</strong>
              {candidate.files ? <FilePreview files={candidate.files} original={project?.source}/> : <pre>{candidate.text}</pre>}
              <button className="core-primary" disabled={busy || !online}
                onClick={() => act('select', { nodeId: n.id })}>采纳此方案</button>
            </article>;
          })}
        </>}
        {state.winner && <p>已采纳 · {nameOf(assigned[nodes.findIndex(n => n.id === state.winner)])}</p>}
        {project && state.documents && <>
          <h3>{status === 'completed' ? '已写入项目' : state.syntaxIssue ? '上次通过语法检查的候选' : needsRevision ? '待修改文件' : conflict ? '原候选文件' : '候选文件'}</h3>
          {batches?.length?<section aria-label="分批审阅">
            <p>{status==='awaiting_merge_approval'?'已核对 '+accepted.length+' / '+batches.length+' 批':'共 '+batches.length+' 批'} · {Object.keys(state.documents).length} 个文件。变更后需要重新核对。</p>
            {batches.map((g,i)=><details key={g.id}>
              <summary>第 {i+1} 批 · {g.changes} / {g.files.length} 个文件有变化 · {Math.ceil(g.bytes/1024)} KiB {accepted.includes(g.id)&&' · 已核对'}</summary>
              <FilePreview files={state.documents!} original={project.source} paths={g.files}/>
              {status==='awaiting_merge_approval'&&<label className="core-option"><input type="checkbox" disabled={!online||busy}
                checked={accepted.includes(g.id)} onChange={e=>setReviewed({scope:approvalKey,ids:e.currentTarget.checked?
                  [...accepted,g.id]:accepted.filter(id=>id!==g.id)})}/>我已核对第 {i+1} 批</label>}
            </details>)}
          </section>:<FilePreview files={state.documents} original={project.source}/>}
          {status==='completed'&&<GitDelivery key={current.id+current.updatedAt} id={current.id}/>}
          {Object.entries(state.documents).some(([file,body])=>body!=null&&/\.html?$/i.test(file))&&
            <button type="button" disabled={busy||!online} onClick={onPreview}>
              {status==='completed'?'预览已交付网页':'预览候选网页'}
            </button>}
          {status === 'awaiting_test' && <>
            <p>请先检查候选代码。运行测试会在临时目录执行代码，请仅运行可信内容。此时不会写入项目。</p>
            {!project.suite && <details><summary>查看测试文件</summary><pre>{project.source?.[project.test!]}</pre></details>}
          </>}
        </>}
        {!project && !['completed','awaiting_merge_approval','rejected','needs_revision'].includes(status) && state.documents && <article>{state.documents['result.md']}</article>}
        {state.reviews?.map((r, i) => (
          <div className="core-review" key={r.invocationId}>
            <p>第 {i + 1} 轮审查 · {r.passed ? '通过' : r.unproven ? (r.probe?.status==='matched'?'复测与预期一致，未证实退回理由':'反例无法验证，等待重新核对') : r.reason || '未收到有效结论，尚未判定交付质量'}
              {r.objection && <span title={r.objection}> · {r.objection.slice(0,180)}</span>}</p>
            {r.quote && <details>
              <summary>审查依据{r.previousResolved != null && (r.previousResolved ? ' · 上轮问题已解决' : ' · 上轮问题仍存在')}</summary>
              <blockquote>{r.quote}</blockquote>
              <p>{r.reading}</p>
              {r.conflictingReading && r.conflictingReading !== r.reason && <p>{r.conflictingReading}</p>}
            </details>}
          </div>
        ))}
        {state.evidence.filter(e => e.validity !== 'superseded' && e.gateId!=='build'&&e.gateId!=='project_scripts').map(e => <div key={e.id}>
          <p>{e.kind==='non_empty_check'?'文本非空检查':e.gateId === 'delivery' ? project ? '交付范围检查' : '文本交付检查' :
            e.gateId === 'browser_test' ? '含浏览器验收 · ' + e.tests + ' 项' : e.gateId === 'node_test' ? (project?.projectTests?({go:'Go 实测 · ',rust:'Rust 实测 · ',mixed:'联合实测 · '})[project.projectTests.id]:e.adapter?.mode==='pytest'?'pytest 实测 · ':(e.adapter?.id??project?.adapter?.id)==='python'||project?.python?'Python 函数测试 · ':'Node 测试 · ') + (e.tests??0) + ' 项' : e.gateId} · {oldTextCheck&&e.gateId==='delivery'?'旧版记录 · 内容待核对':e.validity === 'valid' ? (conflict ? '原候选' : '') + label(e.status) : '已失效'}</p>
          {e.gateId === 'delivery' && !!e.checks?.length && <p>已检查语法 · {e.checks.map(c => c.file).join(' · ')}</p>}
          {e.detail && <pre>{e.detail}</pre>}
        </div>)}
        {project && !project.projectTests && !project.pytest && !project.test && !automatic?.generateTests && state.documents && <p>未指定自动化测试。请在确认写入前检查文件。</p>}
        {!!state.cancellation?.unresolvedInvocationIds.length && <p>仍有 {state.cancellation.unresolvedInvocationIds.length} 次调用等待取消确认。</p>}
        <div tabIndex={-1} data-step="ledger">{ledger.length > 0 ? <Suspense fallback={<p>读取资源账本…</p>}>
          <UsageLedger task={current} entries={ledger} disabled={!online || busy}
            reconcile={body => act('reconcile',body)}/>
        </Suspense> : !!state.invocations.length&&<p>暂无资源账本，单轮用量可在执行记录查看。</p>}</div>
        <div tabIndex={-1} data-step="actions" className={pinned?'pinned-approval':undefined} data-collapsed={pinned&&shortApproval}>
          {pinned&&<button className="approval-size" aria-expanded={!shortApproval} onClick={()=>toggleApproval(!shortApproval)}>{shortApproval?'展开审批':'收起审批'}</button>}
          <TaskSection task={current} part="Approval">
        {status === 'awaiting_approval' && <>
          {!!current.channelSeats?.length&&<div className="approval-routes">
            {[...new Set(upcoming)].map(agent=>{
              const seat=current.channelSeats!.find(m=>m.agentId===agent)
              if(!seat)return <span key={agent}>{nameOf(agent)}</span>
              const model=seat.modelId??(agent.startsWith('neko:')?agent.slice(5):'')
              const effort=seat.reasoningEffort||model.match(/-(low|medium|high|xhigh)$/)?.[1]
              return <span key={agent}><b>{memberName(seat.id)??nameOf(agent)}</b> · {seat.driverId&&seat.driverId+' · '}{model?modelName({model:model.replace(/-(low|medium|high|xhigh)$/,'')}):'旧记录未保存型号'} · {effort?strength(effort):seat.modelId?'默认档':'旧记录未保存档位'}</span>
            })}
            <span>计划最多 {state.policy.budgets.maxCalls} 次 · {Math.ceil(state.policy.budgets.maxWallMs/60000)} 分钟</span>
          </div>}
          {fishPlan && <p>百炼预算 {state.policy.budgets.maxCost ? '¥'+state.policy.budgets.maxCost.amount : '未知'}，授权最多 {maxFish} 次，{Math.ceil(state.policy.budgets.maxWallMs/60000)} 分钟内有效。实际扣费以账单为准。</p>}
          {participants.some(id => id.startsWith('neko:gemini-')) && <p>猫猫使用本机 Antigravity 的 Gemini 额度。</p>}
          {participants.includes('codex') && <p>Codex 使用本机 ChatGPT 订阅额度。</p>}
        </>}
        {reason==='SCOPE_REVIEW'&&<ScopeReview key={current.updatedAt} id={current.id} busy={busy||!online}
          submit={fields=>perform(()=>projectAction('scope',{...fields,expectedUpdatedAt:current.updatedAt,planVersion:state.planVersion}))}/>}
        <div className="core-actions">
          {!needsRevision && !['awaiting_merge_approval','completed','rejected','failed','cancelled','cancelling'].includes(status) &&
            <button disabled={busy || !online || !!current.writebackIssue} onClick={() => act('cancel')}><Square size={13}/>取消任务</button>}
          {['running','testing','reconnecting','queued','planning'].includes(status)&&<button disabled={!online||busy} onClick={async()=>{
            if(!await ask('停止所有未完成的编排任务？执行中的调用将等待退出回执，已发生的费用仍需核对。'))return;
            void perform(async()=>{
              const result=await core.stopAll();
              reportStops('已请求停止 '+result.stopped.length+' 项，待确认 '+result.stopped.filter(s=>s.status==='cancelling').length+' 项，写回中或待恢复 '+result.pendingWrites.length+' 项。');
              return (await core.task(current.id)).task;
            });
          }}>停止全部</button>}
          {stopReport&&<small role="status">{stopReport}</small>}
          {pending && !['planning','testing','cancelling'].includes(status) && <button disabled={busy || !online} onClick={() => act('pause')}><Pause size={14}/>暂停</button>}
          {!conflict && (project?.live||project?.projectTests||project?.pytest) && (status==='awaiting_merge_approval'||(needsRevision&&['PROJECT_INCOMPLETE','TEST_INCOMPLETE','BUILD_UNAVAILABLE'].includes(reason??'')))&&
            <button title="只复测当前候选，重新构建并运行已选测试，不调用模型" disabled={busy||!online}
              onClick={()=>perform(()=>projectAction('test',{expectedUpdatedAt:current.updatedAt,subjectHash:state.subjectHash}))}>
              <RefreshCw size={14}/>仅重新验收</button>}
          {!conflict && !project?.live && state.planning?.native && state.planning.generateTests && reason==='ENGINE_ERROR' &&
            status==='blocked' && state.subjectHash && !state.testResult && <button disabled={busy||!online}
            title="从当前候选恢复，后续自动返工和视觉复核会使用剩余预算"
            onClick={()=>perform(()=>projectAction('test',{expectedUpdatedAt:current.updatedAt,subjectHash:state.subjectHash}))}>
            <RefreshCw size={14}/>恢复自动验收</button>}
          {!conflict && status === 'awaiting_test' && <button disabled={busy || !online} className="core-primary"
            onClick={() => project?.live ? perform(()=>projectAction('test',{expectedUpdatedAt:current.updatedAt,subjectHash:state.subjectHash})):act('test', { subjectHash: state.subjectHash })}><Play size={14}/>运行本地测试</button>}
          {!conflict && status === 'paused' && <button disabled={busy || !online} className="core-primary" onClick={() => act('resume')}><Play size={14}/>继续</button>}
          {!current.writebackIssue&&!!extras.length&&['awaiting_approval','awaiting_merge_approval'].includes(status)&&
            <div className="core-file-ops scope-risk">
              <strong>单独核对补充文件 · {extraPaths.length} / {extras.length}</strong>
              <p>这些内容随交付一并写入。主验收仍使用原条件，未执行补充测试或安装依赖。请留意新增脚本。</p>
              {extras.map(file=><details key={file.path}>
                <summary>{file.kind==='dependency'?'依赖或锁文件':file.kind==='test'?'补充测试':'其他文件'} · <code>{file.path}</code></summary>
                {project?.source?.[file.path]!==undefined&&<><strong>原内容</strong><pre>{project.source[file.path]}</pre></>}
                <strong>待交付</strong><pre>{file.value}</pre>
                <label className="core-option"><input type="checkbox" checked={extraPaths.includes(file.path)}
                  onChange={e=>setExtraReview({scope:approvalKey,paths:e.currentTarget.checked?[...extraPaths,file.path]:extraPaths.filter(f=>f!==file.path)})}/>已核对 {file.path}</label>
              </details>)}
            </div>}
          {!current.writebackIssue && project?.fileOps?.length && ['awaiting_approval','awaiting_merge_approval'].includes(status)&&
            <div className="core-file-ops">
              <strong>{status==='awaiting_approval'?'拟在成员副本中执行':'即将写入项目'}</strong>
              {project.directoryOps?.map(move=><details key={move.from}>
                <summary>移动目录 <code>{move.from}/</code> → <code>{move.to}/</code> · {move.files.length} 个文件</summary>
                <small>含 {move.dirs.length-1} 个子目录。将移除旧目录，保留原目录结构。</small>
                {move.files.map(file=><div key={file}><code>{file}</code></div>)}
              </details>)}
              {project.fileOps.filter(op=>!project.directoryOps?.some(d=>op.from.startsWith(d.from+'/'))).map(op=><div key={op.from}>
                {op.to?'重命名':status==='awaiting_merge_approval'&&state.documents?.[op.from]!==null?'裁决后保留':'删除'}
                {' '}<code>{op.from}</code>{op.to&&<> → <code>{op.to}</code></>}
              </div>)}
              <label className="core-option"><input type="checkbox" checked={!needsConsent}
                onChange={e=>setConfirmed(e.target.checked?approvalKey:'')}/>我已核对上述文件操作</label>
            </div>}
          {status === 'awaiting_merge_approval' && editing!==current.updatedAt && <>
            <button disabled={busy || !online || !!current.writebackIssue} onClick={()=>{setChange('');setLocalOnly(false);setEditing(current.updatedAt)}}>需要修改</button>
            <button disabled={busy || !online || !!current.writebackIssue} onClick={async()=>{if(await ask('结束且不采纳这次交付？保留历史，不写入项目。'))await perform(() => approve(false))}}>结束且不采纳</button>
          </>}
          {status==='awaiting_merge_approval'&&revisionEditor}
          {!conflict && editing!==current.updatedAt && ['awaiting_approval','awaiting_merge_approval'].includes(status) &&
            <button disabled={busy || !online || needsConsent || needsExtras || needsBatches} className="core-primary" onClick={() => perform(() => approve(true))}>
              <Check size={15}/>{status === 'awaiting_approval' ? state.planning?.native?'授权原生执行':project?.live?'授权执行项目脚本':state.replans?.length ? '确认修订并继续' : automation?.autoDeliver ? '授权执行与自动写入' : fishPlan ? '授权并执行' : '确认执行'
                : project ? '确认并写入项目' : '确认交付'}
            </button>}
        </div>
        </TaskSection></div>
      </>}
    </div>
  </section>;
  return current ? render({ refreshLedger:()=>pump.current?.request(), observation, task: current, focusNode:node=>{
    if(!current.orchestration.plan?.nodes.some(n=>n.id===node))return;
    camera.current={version:current.orchestration.planVersion,selected:node};
    position.current.step=node;
    setBoardKey(n=>n+1);
  }, ledger, member, selectMember, progress, position:position.current,
    async amend(note,maxCalls) {
      const next=await post('/'+id+'/amend',{note,maxCalls,expectedUpdatedAt:current.updatedAt});
      scrollTop.current=0;setTask(next);refresh();
    }
  }) : progress(()=>{});
}
