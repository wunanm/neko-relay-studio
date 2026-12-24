import {catSeat,levels} from '../services/models';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {useTaskMcp} from './TaskMcp';
import {useProjectMemory} from './ProjectMemory';
import {EnvironmentPreview} from './EnvironmentPanel';
import {useProjectInspection,targetProblem} from './ProjectInspection';
import { useLiveProject } from './ProjectScripts';
import { useTeamSettings,useProjectContext } from './TeamSetup';
import { flatten } from './RichInput';
import { relayApi } from '../services/api';
import { ArrowRight, FolderOpen } from 'lucide-react';
import { core, nameOf, reasons, strategies, type Strategy, type Agent } from '../services/core';
import { SpeakerAvatar } from './NekoIcons';
import './CoreDesk.css';

const AdaptivePanel = lazy(() => import('./AdaptivePanel'));

const isCat = (a: Agent) => a.agentId.startsWith('neko:gemini-');
const needsProbe=(a:Agent)=>isCat(a)||a.agentId==='claude'||a.agentId==='opencode';
const available = (a: Agent) => a.dispatchable!==false && (!a.health?.status || a.health.status === 'available');
const catNote = (a: Agent) => a.health?.status === 'checking' ? '正在检查 Gemini 额度…'
  : reasons[a.health?.reason ?? ''] ?? '暂不可用';

function Member({ agents, role, value, change }: {
  agents: Agent[]; role: string; value: string; change: (id: string) => void;
}) {
  const agent = agents.find(a => a.agentId === value);
  return <label className="core-member">
    <SpeakerAvatar speaker={value} size={38} interactive={false} />
    <span><small>{role}</small>
      <select className="companion-picker" aria-label={role} value={value} onChange={e => change(e.target.value)}>
        {!agent && <option value="">请选择成员</option>}
        {agents.map(a => (
          <option key={a.agentId} value={a.agentId} disabled={!available(a)}
            data-portrait={isCat(a) ? a.modelId.split('-').at(-2) : a.agentId}
            data-detail={available(a) ? a.modelId : catNote(a)}>
            {a.displayName ?? nameOf(a.agentId)}
          </option>
        ))}
      </select>
      <small title={agent?.modelId}>{agent?.modelId}</small>
    </span>
  </label>;
}

const paths = (value: string) => value.split(/[，,\n]/).map(p => p.trim()).filter(Boolean);

function operations(value:string) {
  return value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean).map(line=>{
    const path=(s:string)=>s.trim().replaceAll('\\','/');
    if(line.startsWith('- '))return {kind:'delete',from:path(line.slice(2))};
    const [from,to='',...rest]=line.split('->').map(path);
    if(from.endsWith('/')&&to.endsWith('/'))return {kind:'directory',from:from.slice(0,-1),to:rest.length?'':to.slice(0,-1)};
    return {kind:'rename',from,to:rest.length?'':to};
  });
}

function FileFields({ workspace, name, placeholder, value, change, test = false, required = false }: {
  workspace: string; name: string; placeholder: string; value: string; change: (value: string) => void;
  test?: boolean; required?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<string[]>();
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  useEffect(() => {
    if (!open || !workspace) return;
    let stale = false;
    setError('');
    setItems(undefined);
    relayApi.treeFor(workspace).then(res => {
      if (!stale) setItems(flatten(res.tree).filter(p => !/[，,\n]/.test(p) &&
        (!test || /\.(?:test|spec)\.[cm]?js$/i.test(p))));
    }).catch(e => { if (!stale) setError(e.message); });
    return () => { stale = true; };
  }, [workspace, open, test]);
  useEffect(() => {
    if (open && (items || error)) picker.current?.scrollIntoView({ block: 'nearest' });
  }, [open, items, error]);
  const selected = paths(value);
  const visible = items?.filter(p => p.toLowerCase().includes(query.toLowerCase()));
  const props = { placeholder, required, value, className: 'orca-input', 'aria-label': name };
  return <div className="core-paths">
    <div><span>{name}</span><button type="button" disabled={!workspace} aria-expanded={open}
      onClick={() => setOpen(!open)}><FolderOpen size={13}/>{open ? '收起' : '从项目选择'}</button></div>
    {test ? <input {...props} onChange={e => change(e.target.value)}/> :
      <textarea rows={2} {...props} onChange={e => change(e.target.value)}/>}
    {open && <div ref={picker} className="core-picker">
      <input type="search" className="orca-input" placeholder="按文件名筛选" value={query}
        onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}/>
      {error ? <small>{error}</small> : !visible ? <small>正在读取目录…</small> : !visible.length ?
        <small>没有匹配文件，可以直接输入路径。</small> : visible.map(file =>
        <button type="button" key={file} aria-pressed={selected.includes(file)} onClick={() => {
          if (test) { change(file); setOpen(false); }
          else change((selected.includes(file) ? selected.filter(p => p !== file) : [...selected, file]).join('\n'));
        }}>{selected.includes(file) ? '✓ ' : '+ '}{file}</button>)}
    </div>}
  </div>;
}

export function useTaskSetup(enabled: boolean, type: 'smartText' | 'smart' | 'project' | 'single' | 'dual', workspace: string, command:string,firstMember?:string,firstImage?:string,firstPage=false,remoteWorker=false,channelId?:string,channelAgents?:string[],channelRevision?:number,channelLabels?:Record<string,string>) {
  const textOnly=type==='smartText';
  const smart = type === 'smart'||textOnly;
  const [preference, setPreference] = useState('balanced');
  const [excluded, setExcluded] = useState<string[]>([]);
  const project = type === 'project';
  const [strategy, choose] = useState<Strategy>(firstPage?'single':'race');
  const [files, setFiles] = useState('');
  const [discovery,discover]=useState(false);
  const [exclude,excludePaths]=useState('');
  const [changes,setChanges]=useState('');
  const [second, setSecond] = useState('');
  const [refs, setRefs] = useState('');
  const [testFile, setTestFile] = useState('');
  const [acceptance, setAcceptance] = useState('manual');
  const [autoWrite, setAutoWrite] = useState(false);
  const [autonomous,setEngineering]=useState(true);
  const engineering=type==='smart'&&autonomous;
  const [useNative,setNative]=useState(false);
  const [batch,setBatch]=useState(false);
  const [batchSize,setBatchSize]=useState({paths:32,kib:256});
  const exploring=engineering&&discovery;
  const native=smart&&engineering&&useNative&&!exploring;
  const batchReview=(native||exploring)&&batch?batchSize:undefined;
  useEffect(()=>{setBatch(false)},[workspace,type,native]);
  const invalidBatch=!!batchReview&&(!Number.isInteger(batchReview.paths)||batchReview.paths<1||batchReview.paths>64||
    !Number.isInteger(batchReview.kib)||batchReview.kib<16||batchReview.kib>512);
  const selectedOps=native?operations(changes):[];
  const invalidOps=selectedOps.some(op=>!op.from||op.from.endsWith('/')||op.from.includes('->')||
    (op.kind!=='delete'&&(!op.to||op.to.endsWith('/')||op.to.toLowerCase()===op.from.toLowerCase())));
  const fileOps=selectedOps.filter(op=>op.kind!=='directory');
  const directoryOps=selectedOps.filter(op=>op.kind==='directory').map(({from,to})=>({from,to}));
  const memory=useProjectMemory({active:enabled,workspace,command});
  const context=useProjectContext(type==='smart'&&!exploring&&enabled,workspace,command);
  const runtime=useLiveProject(smart&&engineering&&!exploring&&enabled,workspace);
  const inspection=useProjectInspection(smart&&engineering&&!exploring&&enabled,workspace,native,runtime.live);
  const {python,pytest,adapter,targets}=inspection;
  const projectTests=targets.length>0;
  const projectName=adapter==='mixed'?'联合验收':adapter==='go'?'Go 工程验收':adapter==='rust'?'Rust 工程验收':'项目自带测试';
  const projectOptions=projectTests?{adapter,targets}:python?{adapter:'python',...(pytest&&{pytest:true})}:{};
  const scope=[...new Set([...paths(files),...fileOps.flatMap(op=>op.to?[op.from,op.to]:[op.from])])];
  const hasTest = !textOnly && !python && !projectTests && !runtime.live && (type==='smart' || project) && !!testFile.trim();
  const generateTests = type==='smart' && !hasTest && !pytest && !projectTests;
  const [target,selectTarget]=useState<string>();
  const visual=!python&&!!(generateTests&&firstImage&&firstImage===target);
  useEffect(()=>{selectTarget(undefined)},[enabled,workspace,firstImage,python,projectTests]);
  const adapterProblem=exploring?'':inspection.pending?'请重新识别工程并核对所选目录及工具链。':
    (pytest||projectTests)&&selectedOps.length?'项目自带测试不支持同时删除或重命名，请清空操作列表。':
    projectTests?targetProblem(targets,scope):
    python&&(!scope.length||scope.some(f=>!f.endsWith('.py')))?'请在文件范围中指定本次交付的 .py 文件。':
    engineering&&smart&&!runtime.live&&scope.some(f=>/\.(go|rs)$/.test(f))?'请先识别工程，在原生工作区选择 Go、Rust 或联合验收。':
    !python&&engineering&&smart&&!runtime.live&&scope.length&&scope.every(f=>/\.py$/i.test(f))?
      '请识别工程并启用原生工作区，选择 Python 验收方式。':'';
  const automation = !textOnly && (projectTests || pytest || generateTests || (hasTest && acceptance !== 'manual'))
    ? { maxReworks: 2, ...(native && visual && {visualReserve:2}), autoDeliver: !native && !runtime.live && (generateTests ? autoWrite : acceptance === 'deliver') } : undefined;
  const [first, setFirst] = useState(false);
  const split = strategy === 'parallel_split' || strategy === 'hybrid';
  const dual = project ? strategy !== 'single' : type === 'dual';
  const [agents, setAgents] = useState<Agent[]>();
  const [coreOnly,setCoreOnly]=useState(false);
  const [allowSubtasks,setAllowSubtasks]=useState(false);
  const [peers,choosePeers]=useState<string[]>([]);
  const [peerCap,setPeerCap]=useState(2);
  const [fileDrafts,permitFiles]=useState(false);
  const [error, setError] = useState('');
  const [author, setAuthor] = useState(firstMember??'');
  const [critic, setCritic] = useState('');
  const [rework, setRework] = useState(false);
  const [integrationLimit,setIntegrationLimit]=useState('64000');
  const [cost, setCost] = useState('0.10');
  const request = useRef<{ signature: string; key: string } | undefined>(undefined);

  useEffect(() => {
    if (!enabled) return;
    let stale = false;
    setError('');
    setAgents(undefined);
    core.registry().then(async list => {
      if (stale) return;
      setCoreOnly(!!list.features?.coreOnly);
      setAllowSubtasks(!!list.features?.subtasks);
      setExcluded(list.agents.filter(a=>a.explicit).map(a=>a.agentId));
      const checking = list.agents.some(a => needsProbe(a) &&
        (!a.health?.checkedAt || Date.now() - Date.parse(a.health.checkedAt) >= 60000));
      if (!checking) return setAgents(list.agents);
      // Keep Codex and Bailian selectable while agy reads the shared quota.
      setAgents(list.agents.map(a => needsProbe(a) ? { ...a, health: { status: 'checking' } } : a));
      const fresh = await core.registry(true);
      if (!stale) setAgents(fresh.agents);
    }).catch(e => {
      if (stale) return;
      setAgents(prev => prev?.map(a => needsProbe(a)
        ? { ...a, health: { status: 'unavailable', reason: isCat(a)?'NEKO_QUOTA_UNKNOWN':'CLI_NOT_READY' } } : a));
      setError(e.message);
    });
    return () => { stale = true; };
  }, [enabled]);

  const roster:Agent[]=[...(agents??[])];
  if(agents&&channelId&&(type==='single'||type==='dual')){
    for(const agentId of channelAgents??[]){
      if(agentId.startsWith('neko:claude-')&&!roster.some(a=>a.agentId===agentId))
        roster.push({agentId,modelId:agentId.slice(5),displayName:'小克 · Antigravity',health:{status:'available'}});
    }
  }
  const options = roster.filter(a => (!channelId||channelAgents?.includes(a.agentId)&&(!a.agentId.startsWith('neko:claude-')||type==='single'||type==='dual'))&&(available(a) || isCat(a)))
    .map(a=>channelId?{...a,displayName:({codex:'小龙 · Codex',claude:'小克 · Claude Code',dsh:'大肥鱼 · 百炼'}[a.agentId]??(a.agentId.startsWith('neko:claude-')?'小克 · Antigravity':isCat(a)?'猫猫 · '+nameOf(a.agentId):a.displayName))}:a);
  const [tiers,setTiers]=useState<Record<string,string>>({});
  const cats = options.filter(isCat);
  const tierFor=(seat:string)=>{
    const ids=cats.filter(a=>available(a)&&catSeat(a.agentId)===seat).map(a=>a.agentId);
    // Never substitute a different tier for an explicit choice.
    return tiers[seat]??(firstMember&&catSeat(firstMember)===seat?firstMember:
      ids.includes(seat+'-medium')?seat+'-medium':ids[0]??seat+'-medium');
  };
  const eligible = options.filter(available).filter(a=>{
    const seat=catSeat(a.agentId);
    return seat===a.agentId||a.agentId===tierFor(seat);
  });
  const selected = options.filter(available).find(a => a.agentId === author);
  const primary = selected ?? (firstMember&&!smart ? undefined : channelId ? channelAgents?.map(id=>eligible.find(a=>a.agentId===id)).find(Boolean) : eligible.find(a => a.agentId === 'dsh') ?? eligible[0]);
  const reviewers = options.filter(a => catSeat(a.agentId)!==catSeat(primary?.agentId??''));
  const secondary = reviewers.find(a => available(a) && a.agentId === critic) ?? reviewers.find(available);
  const team=useTeamSettings(smart&&enabled,eligible,excluded,setExcluded,engineering,visual,textOnly);
  const candidates = eligible.filter(a => team.pool.includes(a.agentId));
  const external=(smart ? candidates : [primary,...(dual ? [secondary] : [])]).filter((a):a is Agent=>!!a?.explicit);
  const [permitted,confirm]=useState('');
  useEffect(()=>{
    discover(false);excludePaths('');setChanges('');setFiles(firstPage?'neko-todo.html':'');setRefs('');setSecond('');setTestFile('');confirm('');
  },[workspace,firstPage]);
  useEffect(()=>{discover(false);confirm('');setNative(false);setAutoWrite(false);setAcceptance('manual');selectTarget(undefined);request.current=undefined},[type,enabled,workspace,strategy]);
  const binding=JSON.stringify([type,workspace,external.map(a=>a.agentId),memory.selection]);
  const hasFish = smart ? candidates.some(a => a.agentId === 'dsh') : primary?.agentId === 'dsh' || (dual && secondary?.agentId === 'dsh');
  const mcp=useTaskMcp(native&&hasFish,workspace);
  const peerChoices=smart&&allowSubtasks&&candidates.some(a=>a.agentId==='codex'&&!team.settings.alternates.includes('codex'))
    ? candidates.filter(a=>a.agentId!=='codex'&&available(a)&&!team.settings.alternates.includes(a.agentId)&&team.settings.roles[a.agentId]!=='reviewer'):[];
  const peerScope=JSON.stringify([workspace,type,textOnly,engineering,native,exploring,team.settings,team.pool,peerChoices.map(a=>a.agentId)]);
  const draftsAvailable=!textOnly&&engineering&&!selectedOps.length&&!runtime.live&&(exploring||!automation?.autoDeliver);
  useEffect(()=>{choosePeers([])},[peerScope]);
  useEffect(()=>{permitFiles(false)},[peerScope,draftsAvailable,peers,files,changes,exclude]);
  const permittedPeers=peerChoices.filter(a=>peers.includes(a.agentId)).map(a=>a.agentId);
  const subtasks=permittedPeers.length?{members:permittedPeers,...(draftsAvailable&&fileDrafts&&{fileDrafts:true}),max:peerCap,parallel:Math.min(2,peerCap,permittedPeers.length)}:undefined;
  const warning = !enabled ? '请先连接本地后端。' : (
    !agents ? error || '正在读取可用成员…' : !primary ? firstMember?'选中的示例成员暂不可用，请返回成员中心确认连接或重新选择。':'还没有可用成员，请检查本机模型或账号配置。' :
    dual && !secondary ? '双人协作需要两位可用成员，可以先选单人执行。' : '');

  const basis=primary?.health?.checkedAt?'状态检查 '+new Date(primary.health.checkedAt).toLocaleString():'已加入候选 · 尚无检查时间';
  const direct=!channelId&&!remoteWorker && type==='single' && !!primary && !hasFish && !external.length && !memory.selection;
  async function create(title: string, workspacePath: string, command: string, attachments?:{files:string[];images:string[];libraryIds:string[]}) {
    if(!primary||!ready)throw Error(warning||'请检查团队和授权设置');
    const author = primary.agentId;
    const critic = secondary?.agentId;
    const rounds = (project ? strategy === 'review_loop' : dual && rework) ? 2 : 1;
    const members = dual ? [author, critic] : [author];
    const initialCalls = smart ? 6 : project && strategy === 'hybrid' ? 3 : members.length * rounds;
    const maxCalls = smart ? team.maxCalls : automation
      ? members.length + Number(strategy === 'hybrid') + members.length * automation.maxReworks
      : initialCalls;
    if(exploring&&(attachments?.images.length||attachments?.files.length||attachments?.libraryIds.length))throw Error('请先移除手动附件，或返回精准范围。');
    if(mcp.problem)throw Error(mcp.problem);
    if(invalidBatch)throw Error('请核对分批审阅设置。');
    if(adapterProblem)throw Error(adapterProblem);
    const body = {
      ...(channelId&&{channelId,channelRevision}),
      title: title || command.split('\n')[0].slice(0, 54), command, workspacePath,
      ...(memory.selection&&{memory:memory.selection}),
      ...(smart ? { mode:'smart', preference,team:team.settings,selection:{candidates:team.pool},
        ...(!textOnly && attachments && (context.snippets.length||attachments.files.length||attachments.images.length||attachments.libraryIds.length)
          ? {context:{...attachments,snippets:context.snippets}}:{}),
        planning: { ...(subtasks&&{subtasks}),...(textOnly?{textOnly:true,files:[],references:[],test:'',proposeFiles:false,generateTests:false}:exploring?{engineering:true,batchReview,files:[],references:[],test:'',proposeFiles:true,generateTests:true,exploration:{exclude:paths(exclude)}}:{ ...projectOptions,...(visual&&{visual:true}),...(engineering&&{engineering:true}),...(native&&{native:true,batchReview}),...(mcp.value&&{mcp:mcp.value}),...(runtime.live&&{live:runtime.choice}),...(fileOps.length&&{fileOps}),...(directoryOps.length&&{directoryOps}),
          files: scope, references: paths(refs), test: hasTest?testFile.trim():'', proposeFiles: !projectTests, generateTests }) }
      } : project ? { mode: 'custom', project: { strategy, members, files: paths(files),
        secondFiles: split ? paths(second) : [], references: paths(refs), test: testFile.trim(),
        racePolicy: first ? 'first_success' : 'all_then_select' } } : dual ? { mode: 'custom', collaboration: { author, reviewer: critic, maxReworks: rounds - 1 },
        selection: { candidates: [author, critic] } } : { mode: 'single', singleAgent: author }),
      approvalPolicy: { plan: direct?'auto':'required', merge: 'required' },
      automation:textOnly?undefined:exploring?{maxReworks:2,autoDeliver:false}:automation,
      budgets: { maxCalls, ...(native&&integrationLimit&&{maxIntegrationTokens:Number(integrationLimit)}), maxWallMs: smart&&engineering?1800000:600000,
        maxCost: hasFish ? { amount: Number(cost), currency: 'CNY' } : undefined },
      unknownResources: hasFish ? { grantsAllowed: true, allowedKinds: ['unknown_quota'] } : undefined
    };
    const signature = JSON.stringify(body);
    if (request.current?.signature !== signature) request.current = { signature, key: crypto.randomUUID() };
    if(external.length){
      if(permitted!==binding||!window.desktopAPI?.members)throw Error('请确认本次外部成员授权');
      await window.desktopAPI.members({action:'permit',task:{...body,idempotencyKey:request.current.key}});
    }
    const { task } = await core.post('', body, request.current.key);
    request.current = undefined;
    confirm('');
    setRework(false);
    setAcceptance('manual');
    setAutoWrite(false);
    discover(false);excludePaths('');setEngineering(true);setNative(false);setPreference('balanced');
    setChanges('');setFiles(''); setSecond(''); setTestFile(''); setRefs('');
    return task;
  }

  const roles = { single: ['执行成员', ''], relay: ['初稿', '接力完善'], parallel_split: ['分工 A', '分工 B'],
    race: ['方案 A', '方案 B'], hybrid: ['接口设计 · 分工 A', '分工 B'], review_loop: ['开发', '独立审查'] };
  const fields = <>
    {project && <div className="core-templates" role="group" aria-label="开发方式">
      {((firstPage?['single','race','relay','review_loop']:['race','relay','review_loop']) as Strategy[]).map(id =>
        <button type="button" aria-pressed={strategy === id} key={id} onClick={() => choose(id)}>
          <strong>{strategies[id][0]}</strong><small>{strategies[id][1]}</small>
        </button>)}
    </div>}
    {warning||!primary ? <small role="status">{warning}</small> : (
    <div className="core-setup">
      {smart ? <>
        <div className="core-goals" role="group" aria-label="调度偏好">
          {Object.entries({balanced:'均衡',quality:'质量优先',economy:'节省费用',speed:'速度优先'}).map(([id, label]) =>
            <button type="button" key={id} aria-pressed={preference === id} onClick={() => setPreference(id)}>{label}</button>)}
        </div>
        {!textOnly&&<><div className="ne-switch">
          <label className="core-option"><input type="checkbox" checked={engineering}
            onChange={e=>{setEngineering(e.target.checked);setNative(false);discover(false)}}/>自主工程</label><small>隔离工作区开发与多语言验收（Node / Python / Go / Rust）</small>
          {engineering&&<div className="core-goals" role="group" aria-label="工程范围">
            <button type="button" aria-pressed={!exploring} onClick={()=>{discover(false);setBatch(false)}}>精准范围</button>
            <button type="button" aria-pressed={exploring} onClick={()=>{discover(true);setNative(false);setBatch(false);setAutoWrite(false);confirm('')}}>开放检索 · 快照</button>
          </div>}
          {exploring&&<label className="core-paths">额外排除的文件或目录
            <textarea className="orca-input" rows={2} value={exclude} onChange={e=>excludePaths(e.target.value)} placeholder="每行一个相对路径，如 private"/>
            <small>先发送最多 10 个匹配片段给团队。确认计划后，成员可按需检索和读取隔离基线中的 JS、TS、CSS 业务源码，在草稿中改动指定文件，按已确认的用例隔离自测。额外业务文件可提交桌面审阅。不开放终端或网络，写回需另行确认。</small>
          </label>}
          {engineering&&!exploring&&window.desktopAPI?.project&&<>
            <label className="core-option"><input type="checkbox" aria-label="原生工作区" checked={native}
              onChange={e=>{setNative(e.target.checked);if(e.target.checked&&acceptance==='deliver')setAcceptance('repair')}}/>原生工作区 · Codex / 猫猫 / 大肥鱼</label>
          </>}
          {(native||exploring)&&engineering&&window.desktopAPI?.project&&<>
              <label className="core-option"><input type="checkbox" aria-label="大改动分批审阅" checked={batch} onChange={e=>setBatch(e.currentTarget.checked)}/>大改动分批审阅</label>
              {batch&&<fieldset className="neko-tiers"><legend>桌面端逐批核对</legend>
                <label>每批路径数<input type="number" className="orca-input" min={1} max={64} value={batchSize.paths||''} onChange={e=>setBatchSize({...batchSize,paths:Number(e.target.value)})}/></label>
                <label>每批 KiB<input type="number" className="orca-input" min={16} max={512} value={batchSize.kib||''} onChange={e=>setBatchSize({...batchSize,kib:Number(e.target.value)})}/></label>
                <small>总计最多 96 个交付路径、1 MiB，单文件 256 KiB。超过每批大小的单文件单列一批。只有全部批次核对后才能统一写回。</small>
                {invalidBatch&&<small role="alert">每批请设置 1–64 个路径、16–512 KiB。</small>}
              </fieldset>}
              {native&&<><label className="core-option">单个集成步骤 Token 预算
              <input type="number" min="1" step="1" placeholder="不限" value={integrationLimit} onChange={e=>setIntegrationLimit(e.target.value)}/>
            </label><small>含返工和缓存输入。达到 80% 提醒，达到预算后暂停新调用。单次调用可能超额，留空不限。</small></>}
            {native&&<small>请给 Codex、猫猫或百炼直连大肥鱼分配开发步骤。成员可读写项目副本。{projectTests?'Neko 负责集成后的构建和项目测试。':pytest?'Codex 和大肥鱼可自测，Neko 代猫猫编译，集成后统一运行 pytest。':python?'Neko 在独立副本中编译并运行函数用例。':'Codex 和猫猫可执行命令，大肥鱼可试构建并运行指定 Node 测试。'}大肥鱼每轮请求单独计费。同一文件可以分给多人，Neko 会按基线合并。需要自动裁决时，请在需求中指定集成成员也负责该文件。仅对可信项目启用，写回前再次确认。</small>}
          </>}
          <small>{engineering?'同一成员可分步实现，工具调用和返工计入预算。原任务内隔离编辑、构建和返工，通用返工最多两轮。修复引入回归时恢复候选检查点。用 @ 文件或只读参考补充本地依赖。':'跨模块协作、隔离草稿与联调构建 · JS / TS / JSX / TSX / CSS'}</small>
        </div>
        {!exploring&&<>{mcp.panel}
        {inspection.panel}
        {!python&&!projectTests&&runtime.panel}
        {engineering&&<EnvironmentPreview workspace={workspace.trim()} disabled={!!adapterProblem||!runtime.ready}
          planning={{adapter:'node',...projectOptions,native,engineering,batchReview,files:scope,references:paths(refs),
            test:hasTest?testFile.trim():undefined,live:runtime.choice}}/>}</>}
        </>}
        {!!cats.length&&<fieldset className="neko-tiers"><legend>哈基米 · Antigravity · 共享额度 {cats.find(available)?.health?.remaining??'—'}%</legend>
          {[...new Set(cats.map(a=>catSeat(a.agentId)))].map(seat=>{
            const id=tierFor(seat);
            return <label key={seat}>{nameOf(seat+'-medium')}
              <select className="orca-input" value={id} onChange={e=>{
                const next=e.target.value;
                team.replace(id,next);
                setTiers({...tiers,[seat]:next});
              }}>{cats.filter(a=>catSeat(a.agentId)===seat).map(a=><option key={a.agentId} value={a.agentId} disabled={!available(a)}>
                {levels[a.modelId.split('-').at(-1) as keyof typeof levels]} · {a.modelId}{available(a)?'':'（不可用）'}
              </option>)}</select></label>
          })}
        </fieldset>}
        {team.panel}
        {!!peerChoices.length&&<details className="core-smart-scope" aria-label="子任务授权">
          <summary>Codex 子任务 · {subtasks?'已选 '+permittedPeers.length+' 位':'关闭'}</summary>
          <small>仅 Codex 执行时可征求下列成员的文本建议。审批后共享任务预算和截止时间，凭证最多生效 15 分钟。子任务不能执行命令、写入文件或再次派生。独立审查者不能参与。</small>
          {peerChoices.map(a=><label key={a.agentId}>
            <input type="checkbox" data-peer={a.agentId} checked={permittedPeers.includes(a.agentId)} disabled={permittedPeers.length>=8&&!peers.includes(a.agentId)}
              onChange={event=>choosePeers(event.currentTarget.checked?[...permittedPeers,a.agentId]:permittedPeers.filter(id=>id!==a.agentId))}/>
            {nameOf(a.agentId)} · {a.modelId}
          </label>)}
          {subtasks&&draftsAvailable&&<label>
            <input type="checkbox" aria-label="允许单文件提案" checked={fileDrafts} onChange={e=>permitFiles(e.currentTarget.checked)}/>
            允许单文件提案 · 每次可向所选成员发送父步骤职责内的一个业务源文件（最多 6 KiB）。仅在隔离副本中生成建议，采纳后需重新验收并手动交付。
          </label>}
          {subtasks&&<label>子任务上限
            <select className="orca-input" value={peerCap} onChange={e=>setPeerCap(Number(e.target.value))}>
              {Array.from({length:8},(_,i)=><option key={i} value={i+1}>{i+1} 次</option>)}
            </select>最多并行 {subtasks.parallel} 个
          </label>}
        </details>}
        {!textOnly&&!exploring&&<>
        <details className="core-smart-scope">
          <summary>限定文件范围与本地测试{(files || refs || hasTest || selectedOps.length) ? ' · 已配置' : projectTests||python?'（必填）':'（可选）'}</summary>
          <FileFields workspace={workspace} name="允许交付的文件" placeholder={projectTests||python?'每行一个业务源码路径':'留空时由 Neko 提议路径'} value={files} change={setFiles}/>
          {native&&<label className="core-paths">删除与重命名（文件或目录）
            <textarea className="orca-input" aria-label="删除与重命名" value={changes} rows={3} aria-invalid={invalidOps} onChange={e=>setChanges(e.target.value)}
              placeholder={'- src/old.ts\nsrc/a.ts -> src/b.ts\nlib/ -> engine/'}/>
            <small>{invalidOps?'请核对路径。移动目录时两端都要以 / 结尾，不支持删除整个目录。':'每行一项。用「- 」删除文件，用「->」重命名。移动目录请写 lib/ -> engine/，另填需修改的调用方。'}</small>
          </label>}
          <FileFields workspace={workspace} name="只读参考" placeholder="src/types.ts" value={refs} change={setRefs}/>
          {!python&&!projectTests&&!runtime.live&&<FileFields workspace={workspace} name="已有 Node 测试文件（优先使用）" placeholder="留空，由 Neko 按需求生成测试" value={testFile} change={setTestFile} test/>}
          {generateTests && !runtime.live && !native && <label className="core-option"><input type="checkbox" checked={autoWrite}
            onChange={e => setAutoWrite(e.target.checked)}/>自动测试覆盖全部核对项和交付文件时，允许通过后自动写入</label>}
        </details>
        <small>{pytest&&'Neko 会发现并运行项目自带的 pytest 测试。'}{generateTests && 'Neko 会为开发任务生成验收用例。'}规划会读取已选引用{directoryOps.length?'和待移动目录的路径清单':''}，确认计划后才读取交付文件内容。</small></>}
      </> : <div className="core-members">
        <Member role={project ? roles[strategy][0] : '执行成员'} agents={options} value={primary.agentId} change={value => {
          if (secondary?.agentId === value) setCritic(primary.agentId);
          setAuthor(value);
        }}/>
        {dual && <>{(!project || (!split && strategy !== 'race')) && <ArrowRight size={18}/>}<Member role={project ? roles[strategy][1] : '独立审查'} agents={reviewers}
          value={secondary!.agentId} change={setCritic}/></>}
      </div>}
      {!smart&&<small>{nameOf(primary.agentId)} · {basis}。可选仅表示符合当前任务条件，额度检查不能保证调用成功。失败时请到成员中心测试连接。</small>}
      {project && <div className="core-scope">
        <div className="core-file-list">
          <FileFields workspace={workspace} required name={split ? '分工 A 的文件' : '交付文件'}
            placeholder="src/main.js" value={files} change={setFiles}/>
          {split && <FileFields workspace={workspace} required name="分工 B 的文件"
            placeholder="src/view.js" value={second} change={setSecond}/>}
        </div>
        <small>填写相对路径，每行一个。支持新建文件。</small>
        <details>
          <summary>只读参考与本地测试{(refs || testFile) && ' · 已配置'}</summary>
          <FileFields workspace={workspace} name="只读参考文件" placeholder="src/types.ts" value={refs} change={setRefs}/>
          <FileFields workspace={workspace} name="现有 Node 测试文件" placeholder="test/main.test.mjs"
            value={testFile} change={setTestFile} test/>
          <small>测试文件留在本机。选择后可设置自动返工与交付。</small>
        </details>
      </div>}
      {hasTest && <div className="core-automation">
        <div className="core-goals" role="group" aria-label="验收方式">
          <small>验收方式</small>
          {Object.entries({ manual: '手动验收', repair: '自动返工', deliver: '自动交付' }).map(([id, label]) =>
            <button type="button" key={id} disabled={native&&id==='deliver'} aria-pressed={acceptance === id}
              onClick={() => setAcceptance(id)}>{label}</button>)}
        </div>
        <small>{automation ? <>
          确认计划后，在临时目录运行所选测试与候选代码。失败摘要会发给修复成员，通用返工最多 {automation.maxReworks} 轮。{automation.visualReserve && "另留两轮处理实测布局或视觉问题，仍受总预算约束。"}
          {automation.autoDeliver ? '通过后自动写入计划内文件。' : '通过后由你确认写入。'}
        </> : '先检查候选代码，再手动运行测试和确认写入。'}</small>
      </div>}
      <div className="core-options">
        {project && strategy === 'race' && <label className="core-option"><input type="checkbox" checked={first}
          onChange={e => setFirst(e.target.checked)}/>首个通过文件检查的方案胜出，停止另一位</label>}
        {!project && dual && <label className="core-option"><input type="checkbox" checked={rework}
          onChange={e => setRework(e.target.checked)}/>审查未通过时，允许修改并复审一次</label>}
        {hasFish && <label className="core-option">百炼任务预算（元）
          <input aria-label="百炼任务预算" type="number" required min="0.000001" step="any" value={cost} onChange={e => setCost(e.target.value)}/>
        </label>}
      </div>
    </div>
    )}
    {cats.length > 0 && !cats.some(available) && (
      <div className="cat-availability" role="status">
        <span className="avatar-stack">{cats.map(a =>
          <SpeakerAvatar key={a.agentId} speaker={a.agentId} size={23} interactive={false}/>
        )}</span>
        <strong>猫猫</strong><span>{catNote(cats[0])}</span>
      </div>
    )}
  </>;
  const ready=!invalidBatch&&!adapterProblem&&!invalidOps&&!mcp.problem&&(!native||!integrationLimit||(Number.isSafeInteger(Number(integrationLimit))&&Number(integrationLimit)>0))&&!warning && (!external.length || permitted===binding) && (!smart || (!team.problem&&!context.busy&&runtime.ready)) && (!project || (!!paths(files).length && (!split || !!paths(second).length))) && !memory.busy;
  const chosen=smart?candidates.filter(a=>!team.settings.alternates.includes(a.agentId)):[primary,...(dual?[secondary]:[])].filter((a):a is Agent=>!!a);
  const count=team.settings.size;
  const group=team.settings.mode==='auto'?'自动选人':team.settings.mode==='count'?'指定 '+count+' 人':'已选 '+count+' 人';
  const pref=({balanced:'均衡',quality:'质量优先',economy:'节省费用',speed:'速度优先'} as Record<string,string>)[preference];
  const maxCalls=smart?team.maxCalls:automation?(dual?2:1)*(1+automation.maxReworks):(dual?2:1)*((project?strategy==='review_loop':dual&&rework)?2:1);
  const summary=<span className="ns-summary">
    <span className="avatar-stack">{chosen.slice(0,4).map(a=><SpeakerAvatar key={a.agentId} speaker={a.agentId} size={25} interactive={false}/>)}</span>
    <span>{smart?group+' · '+pref+(engineering?projectTests?' · '+projectName:pytest?' · pytest 工程验收':python?' · Python 函数验收':runtime.live?' · 真实项目验收':' · 自主工程':''):project?strategies[strategy][0]:dual?'独立审查':'文本交付'}
       · 最多 {maxCalls} 次{hasFish&&' · 百炼 ¥'+cost}</span>
  </span>;
  const quick=enabled&&<div className="ns-references">
    {firstPage&&project&&files==='neko-todo.html'&&strategy==='single'&&
      <small>建议选择空文件夹。计划仅交付 neko-todo.html。确认计划后，可以先预览网页，再确认写入项目。</small>}
    {smart&&!python&&!projectTests&&firstImage&&<label className="ns-visual">
      <input type="checkbox" checked={visual} disabled={!generateTests}
        onChange={e=>selectTarget(e.target.checked?firstImage:undefined)}/>
      <span>按首图验收网页<small>{generateTests
        ? '将目标图与首个场景的桌面、手机截图交给能看图的审查成员，无合适人选时由规划成员对照。每轮计一次调用，发现差异自动返工。'
        : '清空指定的测试文件即可使用自动生成的页面用例。'}</small></span>
    </label>}
    {smart&&automation&&<small>在原任务内自动修订、复测。需要追加预算时先交给你确认。</small>}
    {type==='smart'&&!exploring&&context.panel}
    {smart&&firstImage&&hasFish&&<small className="ns-vision-note">大肥鱼 · 百炼直连 1214 · 附图计入输入用量</small>}
    {memory.panel}
    {(smart||project||dual)&&<Suspense fallback={null}><AdaptivePanel/></Suspense>}
  </div>;
  const alert=warning||adapterProblem||(smart&&(team.problem||(engineering&&!runtime.ready?'请在自定义设置中检查项目脚本。':'')))||
    (project&&!ready&&!external.length?'请在自定义设置中填写交付文件和分工。':'');
  const consent=<>
    {external.length>0&&<label className="core-option ns-consent"><input type="checkbox" checked={permitted===binding}
      onChange={e=>confirm(e.target.checked?binding:'')}/>本次允许将需求、勾选的项目约定和授权文件发送给 {external.map(a=>a.displayName).join('、')}。接口可能收费，单价与余额未知。{smart?'规划也会调用模型。':''}</label>}
  </>;
  const delivery=textOnly?'仅交付文本':smart?(automation?.autoDeliver?'全覆盖验收通过后可自动写入':'写入前由你确认'):'';
  const recipient=chosen.map(a=>channelLabels?.[a.agentId]??(nameOf(a.agentId)+'（'+a.modelId+'）')).join('、');
  const confirmReason=hasFish?'按量计费 · 百炼上限 ¥'+(cost||'待填'):external.length?'外部连接':remoteWorker?'远程执行':memory.selection?'已附记忆':dual?'多人协作':'需授权';
  return {coreOnly,maxCalls,recipient,confirmReason,fields,create,quick,consent,summary,delivery,alert,ready,noMember:!!agents&&!primary,direct,model:primary?.modelId};
}
