import {loadRecord,saveRecord} from '../services/localHistory';
import type { CoreView } from './CoreDesk';
import { agentNames } from './CoreWorkbench';
import { core,nameOf } from '../services/core';
import {targetFor,taskStamp,type CardNavigation} from '../services/cardTargets';
import { DEFAULT_GPT_MODEL } from '../services/models';
import { useLibrary } from './Library';
import { RichInput, useDraft, clearSent, sendPick } from './RichInput';
import { CardMessage, useChatCards, recordCard } from './ChatCards';
import { ChatReply, TeamReply, forgetChat, firstCardTime } from './LiveReply';
import { Dashboard } from './Dashboard';
import { estimateTokens, pack } from '../services/context';
import { ContextWindowPopover } from './ContextWindowPopover';
import { ModelPicker } from './ModelPicker';
import { ChibiAvatar, resolveSpeakerVisual, SpeakerAvatar } from './NekoIcons';
import { useMemo, useState, useEffect, useRef, useSyncExternalStore } from 'react';
import { Send, Square } from 'lucide-react';
import type { RelayTask, ModelCatalog, ReasoningEffort, Usage } from '../types/relay';
import { useSharedQuota } from '../services/watchQuota';
import { relayApi } from '../services/api';
import { family, fit, FISH_EFFORTS, friendlyModelName, levels } from '../services/models';
const name = (m?: string) => m?.startsWith('api-')?nameOf(m):friendlyModelName(m);
const clock = (at: string) => !Number.isFinite(Date.parse(at)) ? '' : new Date(at).toLocaleString('zh-CN', { hour12: false });
const tokens = (u?: Usage) =>
  u ? `输入 ${u.input.toLocaleString()} · 输出 ${u.output.toLocaleString()} Token` : 'Token 未返回';
function actors(t: RelayTask) {
  const a = t.team;
  return a
    ? [
        a.planner || t.gptModel || DEFAULT_GPT_MODEL,
        a.worker,
        a.reviewer || t.gptModel || DEFAULT_GPT_MODEL
      ]
    : [t.gptModel || DEFAULT_GPT_MODEL];
}
export function Roster({ task }: { task: RelayTask }) {
  return (
    <strong className="roster">
      {task.team?.solo
        ? '单 AI · ' + name(task.team.worker)
        : actors(task)
            .map((m, i) => ['拆解', '实现', '审查'][i] + ' ' + name(m))
            .join(' → ')}
    </strong>
  );
}
function steps(t: RelayTask) {
  return [...(t.team?.previous || []), ...(t.team?.events || [])];
}
export function Activity({ task }: { task: RelayTask }) {
  const fallback = task.nekoModel || 'carbon';
  const events = steps(task);
  const [filter, selectActor] = useState('');
  const [expanded, expand] = useState(false);
  const matching = events.map((e,i) => ({e,i})).filter(({e}) => !filter || (e.model || '工坊') === filter);
  return (
    <div className="activity">
      <div className="activity-controls">
        <strong>协作过程 · {events.length} 步</strong>
        <select aria-label="筛选协作成员" value={filter} onChange={e => selectActor(e.target.value)}>
          <option value="">全部成员</option>
          {[...new Set(events.map(e => e.model || '工坊'))].map(m =>
            <option key={m} value={m}>{m === '工坊' ? m : name(m)}</option>)}
        </select>
      </div>
      {!events.length && <small>等待首条协作记录</small>}
      {matching.length > 4 && <button type="button" className="activity-toggle" onClick={() => expand(!expanded)}>
        {expanded ? '收起较早步骤' : '展开前 ' + (matching.length - 4) + ' 步'}
      </button>}
      {(expanded ? matching : matching.slice(-4)).map(({e, i}) => {
        const spk = e.model || '工坊';
        const vis = resolveSpeakerVisual(spk, fallback);
        return (
          <div className="team-activity-row" key={i}>
            <SpeakerAvatar speaker={spk} fallbackVariant={fallback} size={26} />
            <div className="team-activity-body">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <b style={{ color: vis.nameColor }}>{e.model ? name(e.model) : '工坊'}</b>
                <span className={`neko-chip ${vis.chipClass}`} style={{ height: 18, fontSize: 10 }}>
                  {e.role}
                </span>
                <small className="step-number">#{i+1} · {clock(e.at)}</small>
              </div>
              <div style={{ marginTop: 3 }}>{e.note}</div>
              {e.usage && <small style={{ color: 'var(--fg-2)' }}>{tokens(e.usage)}</small>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
type Msg = {
  cardStamp?:string;
  cards?: boolean;
  drafted?: string;
  skills?: string[];
  route?: string;
  name: string;
  text: string;
  at: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  usage?: Usage;
  failed?: boolean;
};
type Chat = { loading?:boolean; unsaved?:boolean; stream?: string; list: Msg[]; pending?: AbortController; error?: string };
const chats = new Map<string, Chat>();
const listeners = new Set<() => void>();
function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
const selectedModels = new Map<string,string>();
const counts=new Map<string,number>();
const pinned=new Set<string>();
const empty:Chat={list:[],loading:true};
function get(id:string){return chats.get(id)??empty}
function notify(){listeners.forEach(cb=>cb())}
function keep(id:string,state:Chat){
  chats.delete(id);
  chats.set(id,state);
  counts.set(id,state.list.length);
  for(const [key,item] of chats){
    if(chats.size<=32)break;
    if(key===id||pinned.has(key)||item.pending||item.loading||item.unsaved)continue;
    chats.delete(key);
    selectedModels.delete(key);
  }
  notify();
}
function restore(id:string){
  if(chats.has(id))return;
  chats.set(id,empty);
  const key='discussion:'+id;
  void loadRecord<Msg[]>(key).then(list=>{
    if(chats.get(id)!==empty)return;
    const messages=Array.isArray(list)?list:[];
    keep(id,{list:messages});
    try{localStorage.setItem('discussion-count:'+id,String(messages.length))}catch{}
  }).catch(()=>{
    let list:Msg[]=[];
    try{
      const legacy=JSON.parse(localStorage.getItem(key)??'[]');
      if(Array.isArray(legacy))list=legacy;
    }catch{}
    keep(id,{list,unsaved:true,error:'无法读取本机历史，本次对话暂存于内存。'});
  });
}
function set(id:string,state:Chat){
  const saving={...state,unsaved:true};
  keep(id,saving);
  void saveRecord('discussion:'+id,state.list).then(()=>{
    try{localStorage.setItem('discussion-count:'+id,String(state.list.length))}catch{}
    if(get(id)===saving)keep(id,state);
  }).catch(()=>{
    if(get(id)===saving)keep(id,{...saving,error:'本机存储不可用，对话仅在本次运行中保存'});
  });
}
function countFor(id:string){
  if(counts.has(id))return counts.get(id)!;
  try{return Number(localStorage.getItem('discussion-count:'+id))||0}catch{return 0}
}
export function ChatCount({id}:{id:string}){
  const count=useSyncExternalStore(subscribe,()=>countFor(id));
  useEffect(()=>{
    try{if(localStorage.getItem('discussion:'+id))restore(id)}catch{}
  },[id]);
  return count>0?<em className="tiny-badge">{count}</em>:null;
}

export function Discussion({
  coreView, showProgress, openPath,
  task,
  catalog,
  openReview,
  online
}: {
  coreView?: CoreView;
  showProgress?: () => void;
  openPath?: (path:string,diff:boolean)=>void;
  openReview: () => void;
  task: RelayTask;
  catalog: ModelCatalog;
  online: boolean;
}) {
  const id = task.id,
    chat = useSyncExternalStore(subscribe, () => get(id));
  useEffect(()=>{
    pinned.add(id);
    restore(id);
    return ()=>{pinned.delete(id)};
  },[id]);
  const lib = useLibrary(task.workspacePath, id);
  const cards = useChatCards(online);
  const [cardMode,setCardMode]=useState('auto');
  const [draftState, updateDraft] = useDraft(id);
  const { text: draft, files, images } = draftState;
  const edit = (text: string) => updateDraft({ text });
  const state = coreView?.task.orchestration;
  const canAmend = coreView && state?.plan && ['awaiting_approval','awaiting_test','needs_revision','awaiting_merge_approval','awaiting_selection'].includes(state.status);
  const maxCalls = state ? Math.max(state.policy.budgets.maxCalls, state.invocations.filter(c=>c.reason!=='INTENT_INTERRUPTED').length+(state.plan?.nodes.length??0)) : 0;
  const amendDialog = useRef<HTMLDialogElement>(null);
  const [note,setNote] = useState(''), [noteError,setNoteError] = useState(''), [submitting,setSubmitting] = useState(false);
  function cardNavigation(message:Msg):CardNavigation|undefined{
    if(!coreView||!state)return;
    const view=coreView;
    const stamp=message.cardStamp;
    return {
      expired:stamp!==taskStamp(view.task),
      resolve:item=>targetFor(view.task,stamp,item),
      async open(item){
        if(!online||view.observation!=='live')throw Error('请先恢复连接并同步任务。');
        const fresh=await core.task(id);
        const action=targetFor(fresh.task,stamp,item);
        if(!action||!get(id).list.includes(message)||!thread.current?.isConnected)throw Error('引用已过期，请刷新任务。');
        if(action.kind==='file'||action.kind==='diff')return openPath?.(action.value!,action.kind==='diff');
        if(action.kind==='revise'){
          if(!canAmend||!amendDialog.current)throw Error('本轮已无法修订。');
          setNote(action.value!);setNoteError('');amendDialog.current.showModal();return;
        }
        if(action.kind==='member')view.selectMember(action.value!);
        if(action.kind==='node')view.focusNode(action.value!);
        showProgress?.();
        requestAnimationFrame(()=>{
          const desk=Array.from(document.querySelectorAll<HTMLElement>('.core-desk')).find(el=>el.dataset.task===id);
          const place=desk?.querySelector<HTMLElement>(action.kind==='approval'?'[data-step="actions"]':action.kind==='node'?'.lb':'[data-step="plan"]')??desk;
          place?.focus({preventScroll:true});place?.scrollIntoView({block:'center'});
        });
      }
    };
  }
  function switchModel(next:string) {
    choose(next);
    if(coreView) selectedModels.set(id,next);
    if (family(next) === 'GPT') setEffort(fit(catalog, next, effort));
    compress(false);
    relay(false);
    attach(false);
  }
  const [mode, setMode] = useState<'auto' | 'direct' | 'harness' | 'switch'>('auto');
  const [fishEffort, setFishEffortState] = useState<ReasoningEffort>(() => {
    try {
      const saved = localStorage.getItem('discussion:fish-effort:' + id) as ReasoningEffort | null;
      if (saved && FISH_EFFORTS.includes(saved)) return saved;
    } catch {}
    const teamEffort = task.team?.fishReasoningEffort;
    return teamEffort && FISH_EFFORTS.includes(teamEffort) ? teamEffort : 'high';
  });
  function setFishEffort(next: ReasoningEffort) {
    setFishEffortState(next);
    try {
      localStorage.setItem('discussion:fish-effort:' + id, next);
    } catch {}
  }
  const [refError, setRefError] = useState('');
  const [model, choose] = useState(selectedModels.get(id) || task.team?.worker || task.gptModel || DEFAULT_GPT_MODEL),
    [effort, setEffortState] = useState<ReasoningEffort>(() => {
      try {
        const saved = localStorage.getItem('discussion:effort:' + id) as ReasoningEffort | null;
        if (saved) return fit(catalog, task.team?.worker || task.gptModel || DEFAULT_GPT_MODEL, saved);
      } catch {}
      return fit(
        catalog,
        task.team?.worker || task.gptModel || DEFAULT_GPT_MODEL,
        task.gptReasoningEffort || 'high'
      );
    }),
    [context, attach] = useState(false),
    [share, relay] = useState(false);
  function setEffort(next: ReasoningEffort) {
    setEffortState(next);
    try {
      localStorage.setItem('discussion:effort:' + id, next);
    } catch {}
  }
  const custom=model.startsWith('api-');
  const [inventory, scan] = useState(catalog.agents);
  const [dashOpen, setDashOpen] = useState(false);
  const { data, loading, error, refresh } = useSharedQuota(id, online, () => {
    void relayApi.getModelCatalog(true).then((v) => {
      if (v.agents) scan(v.agents);
    });
  });
  const [compact, compress] = useState(false);
  const pickerCatalog = useMemo(
    () => ({ ...catalog, agents: inventory || catalog.agents }),
    [catalog, inventory]
  );
  const packed = useMemo(
    () => pack(chat.list, model, share, compact, task, context, ''),
    [chat.list, model, share, compact, task, context]
  );
  const draftToks = useMemo(() => estimateTokens(draft), [draft]);
  const payload = {
    ...packed,
    draftTokens: draftToks,
    after: packed.after + draftToks
  };
  const lastModelUsage = useMemo(
    () =>
      [...chat.list]
        .reverse()
        .find((m) => m.name !== '你' && m.model === model && !m.failed)?.usage,
    [chat.list, model]
  );
  const end = useRef<HTMLDivElement>(null);
  const thread=useRef<HTMLDivElement>(null);
  const restoreChat=useRef(coreView?.position.chat);
  const skipFirstTaskWatch = useRef(true);

  useEffect(() => {
    if(thread.current && restoreChat.current!=null){
      thread.current.scrollTop=restoreChat.current;
      restoreChat.current=undefined;
    } else end.current?.scrollIntoView({ block: 'nearest' });
  }, [chat.list.length, chat.pending]);

  // 1) 协作步骤或任务阶段推进时，自动静默同步额度
  useEffect(() => {
    if (!online) return;
    if (skipFirstTaskWatch.current) {
      skipFirstTaskWatch.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      void refresh(true);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [online, task.stage, task.team?.calls, task.codexRunning, refresh]);

  // 仅在重置时间变化时重排定时器，避免其他卡片更新取消补刷。
  useEffect(() => {
    if (!online || !data) return;
    const now = Date.now();
    const codexResets = (data.windows || [])
      .map((w) => w.reset * 1000)
      .filter((ms) => Number.isFinite(ms) && ms > now);
    const nekoResets = (data.neko || '')
      .split('\n')
      .map((row) => Date.parse(row.split('\t')[3] || ''))
      .filter((ms) => Number.isFinite(ms) && ms > now);
    const upcoming = [...codexResets, ...nekoResets].sort((a, b) => a - b)[0];
    if (!upcoming || upcoming - now > 24 * 3600 * 1000) return;
    const timer = window.setTimeout(
      () => {
        void refresh(true);
      },
      Math.max(1500, upcoming - now + 2500)
    );
    return () => window.clearTimeout(timer);
  }, [online, data?.windows?.map((w) => w.reset).join(), data?.neko, refresh]);
  async function send() {
    const message =
      draft.trim() ||
      (images.length ? '请分析附图' : files.length || lib.ids.length ? '请分析引用文件' : '');
    setRefError('');
    if (lib.busy) return;
    if (
      images.length &&
      (['acp', 'neko-acp'].includes(model) ||
        (model === 'dsh' && (mode === 'harness' || task.proxyPort)))
    ) {
      setRefError('请启用百炼直连或切换视觉模型');
      return;
    }
    if(task.legacyArchive){setRefError('旧任务只读，请从原需求新建后继续讨论。');return}
    if (!online || !message || chat.loading || get(id).pending) return;
    if(custom && (images.length||lib.ids.length)){
      setRefError('兼容 API 对话支持文本与 @项目文件。请移除附图和资料库引用。');
      return;
    }
    const history = payload.history;
    const isGpt = !custom && family(model) === 'GPT';
    const activeEffort =
      isGpt ? fit(catalog, model, effort) : model === 'dsh' ? fishEffort : undefined;
    const list = [
      ...chat.list,
      {
        name: '你',
        text: [
          message,
          ...lib.selected.map((r) => '📎 ' + r.name),
          ...files.map((f) => '@' + f),
          images.length ? '附图 × ' + images.length : ''
        ]
          .filter(Boolean)
          .join('\n'),
        model,
        reasoningEffort: activeEffort,
        at: new Date().toISOString()
      }
    ];
    const pending = new AbortController();
    const clientStreamId = crypto.randomUUID();
    const cardStamp=cards&&coreView?taskStamp(coreView.task):undefined;
    set(id, { list, pending, stream: clientStreamId });
    try {
      const uploaded = await Promise.all(
        images.map((data) => relayApi.upload(id, data, pending.signal))
      );
      const started=performance.now();
      async function askMember(){
        const api=window.desktopAPI?.members;
        if(!api) throw Error('请在桌面端选择已接入的成员。');
        const references=[];
        let size=0;
        for (const path of files){
          const text=await relayApi.readWorkspaceFile(true,id,path,null);
          size+=text.length;
          if(size>60000)throw Error('引用文件合计超过 6 万字，请减少引用。');
          references.push({path,text});
        }
        const prompt=JSON.stringify({message,history,references,...(!coreView&&context&&{context:payload.project})});
        const cancel=()=>{void api({action:'cancelChat',request:clientStreamId})};
        pending.signal.throwIfAborted();
        pending.signal.addEventListener('abort',cancel,{once:true});
        try {
          return await api({action:'chat',id:model,request:clientStreamId,prompt,cards,cardMode,...(coreView&&{taskId:id,context,contextAt:task.updatedAt})}) as
            {model:string;text:string;route:string;usage?:Usage;cards?:boolean};
        } finally {pending.signal.removeEventListener('abort',cancel)}
      }
      const reply = custom ? await askMember() : await relayApi.chat(
        id,
        {
          clientStreamId,
          cards,cardMode,
          files,
          libraryIds: lib.ids,
          attachmentIds: uploaded.map((x) => x.id),
          fishMode: task.proxyPort ? 'harness' : mode,
          directBailian: model === 'dsh' && mode === 'direct' && !task.proxyPort,
          message,
          model,
          ...(isGpt || model === 'dsh' ? { reasoningEffort: activeEffort } : {}),
          context,contextAt:coreView?task.updatedAt:undefined,
          history
        },
        pending.signal
      );
      if(cards){
        const first=firstCardTime(id,clientStreamId);
        recordCard(reply.model,reply.text,performance.now()-started,reply.usage,cardMode,first===undefined?undefined:first-started);
      }
      clearSent(id, draftState);
      lib.sent();
      set(id, { list: [...list, { ...reply,...(reply.cards&&cardStamp&&{cardStamp}), name: name(model), at: new Date().toISOString() }] });
    } catch (e) {
      set(id, {
        list: [
          ...list.slice(0, -1),
          { ...list[list.length - 1], failed: true },
          {
            name: '工坊',
            model,
            failed: true,
            text: pending.signal.aborted ? '已停止，已发生的用量可能仍会计费' : (e as Error).message,
            at: new Date().toISOString()
          }
        ]
      });
    } finally {
      coreView?.refreshLedger?.();
      forgetChat(id, clientStreamId);
      void refresh(true);
    }
  }
  const totals = new Map<string, { n: number; k: number; input: number; output: number }>();
  function count(m: string, n: number, u?: Usage) {
    const t = totals.get(m) || { n: 0, k: 0, input: 0, output: 0 };
    t.n += n;
    if (u) {
      t.k++;
      t.input += u.input;
      t.output += u.output;
    }
    totals.set(m, t);
  }
  for (const m of [...actors(task), model]) count(m, 0);
  for (const e of steps(task))
    if (e.model && e.model !== '工坊') count(e.model, Number(e.role === '调度'), e.usage);
  if (data?.taskId === id) for (const e of data.retroUsage || []) count(e.model, 1, e.usage);
  for (const x of chat.list) if (x.model) count(x.model, Number(x.name === '你'), x.usage);
  const codex5hWin = data?.windows?.find((w) => w.minutes !== 10080);
  const codexWeekWin = data?.windows?.find((w) => w.minutes === 10080);
  const codexSummary = codex5hWin
    ? `Codex 5h ${Math.max(0, Math.round((100 - codex5hWin.used) * 10) / 10)}%`
    : codexWeekWin
      ? `Codex 周 ${Math.max(0, Math.round((100 - codexWeekWin.used) * 10) / 10)}%`
      : !online ? 'Codex 离线' : error.includes('Codex') ? 'Codex 未同步' : 'Codex 同步中';
  const gemini5hStr =
    (data?.neko || '')
      .split('\n')
      .find((r) => r.startsWith('Gemini') && !r.includes('Weekly'))
      ?.split('\t')[2] || (!online ? '离线' : error.includes('猫猫') ? '未同步' : '同步中');

  return (
    <section className="discussion">
      {/* 顶部单行温柔额度条（点击展开完整三栏看板） */}
      <div className="neko-quota-strip">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <i className="neko-dot" style={{ color: 'var(--mint)' }} />
          <b style={{ color: 'var(--fg-0)', fontWeight: 600 }}>{codexSummary}</b>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <i className="neko-dot" style={{ color: 'var(--pink)' }} />
          Gemini 5h <b style={{ color: 'var(--fg-0)', fontWeight: 600 }}>{gemini5hStr}</b>
        </span>
        {typeof data?.money?.coupons === 'number' && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <i className="neko-dot" style={{ color: 'var(--gold)' }} />
            百炼 <b style={{ color: 'var(--fg-0)', fontWeight: 600 }}>¥{data.money.coupons.toFixed(2)}</b>
          </span>
        )}
        <button
          type="button"
          className="neko-quota-strip-btn"
          aria-expanded={dashOpen}
          onClick={() => setDashOpen((v) => !v)}
        >
          {dashOpen ? '收起看板 ▴' : '用量详情 ▾'}
        </button>
      </div>

      {dashOpen && (
        <Dashboard
          data={data}
          loading={loading}
          refresh={() => void refresh(false)}
          online={online}
          error={error}
        >
          {inventory && (
            <div>
              已检测到{' '}
              {[
                inventory.codex && 'Codex',
                inventory.nekoAcp && '猫猫 ACP',
                inventory.acp && 'ACP v1',
                inventory.kimi && 'Kimi',
                inventory.dsh && '大肥鱼 DSH',
                inventory.desktop && '猫猫桌面端',
                inventory.neko && '猫猫 agy'
              ]
                .filter(Boolean)
                .join('、') || '暂无支持的客户端'}
              {inventory.others.length > 0 && ' · 仅识别未接入 ' + inventory.others.join('、')}
              。安装状态不代表已登录。
            </div>
          )}
          {[...totals].map(([m, t]) => (
            <div key={m}>
              <b>{name(m)}</b> · {t.n} 次请求 ·{' '}
              {t.k ? tokens(t) + '（' + t.k + ' 次有记录）' : 'Token 暂无记录'}
            </div>
          ))}
        </Dashboard>
      )}
      <div className="thread" ref={thread} onScroll={event=>{if(coreView)coreView.position.chat=event.currentTarget.scrollTop}}>
        <details>
          <summary>工作记录 · {task.title}</summary>
          <div style={{ display: 'grid', gap: 7, marginTop: 8 }}>
            {task.timeline.map((x) => {
              const spk = x.member || (x.actor === 'neko' ? task.nekoModel || 'carbon' : x.actor);
              const vis = resolveSpeakerVisual(spk, task.nekoModel || 'carbon');
              return (
                <div key={x.id} className="team-activity-row">
                  <SpeakerAvatar
                    speaker={spk}
                    fallbackVariant={task.nekoModel || 'carbon'}
                    size={24}
                  />
                  <div className="team-activity-body">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <b style={{ color: vis.nameColor }}>
                        {x.member ? nameOf(x.member) : coreView ? 'Neko' : { user: '你', neko: '猫猫', gpt: 'GPT 姐姐', system: '工坊' }[x.actor]}
                      </b>
                      <span>· {x.title}</span>
                      <small style={{ color: 'var(--fg-2)', marginLeft: 'auto' }}>
                        {clock(x.timestamp)}
                      </small>
                    </div>
                    {x.detail && <div style={{ marginTop: 2, color: 'var(--fg-1)' }}>{x.detail}</div>}
                  </div>
                </div>
              );
            })}
          </div>
        </details>
        {task.team?.meeting && steps(task).some((e) => e.role === '负责人提案') && (
          <section style={{ marginTop: 12 }}>
            <div className="neko-sec-label" style={{ marginBottom: 8 }}>
              团队圆桌讨论 · 自动协作
            </div>
            {steps(task)
              .filter((e) =>
                [
                  '负责人提案',
                  '实现建议',
                  '交叉评议',
                  '成员建议',
                  '方案决议',
                  '执行者',
                  '审查'
                ].includes(e.role)
              )
              .map((e, i) => {
                const spk = e.model || '工坊';
                const vis = resolveSpeakerVisual(spk, task.nekoModel || 'carbon');
                return (
                  <div key={i} className="neko-chat-row neko-fade">
                    <SpeakerAvatar
                      speaker={spk}
                      fallbackVariant={task.nekoModel || 'carbon'}
                      size={32}
                      className="mt-4"
                    />
                    <div style={{ minWidth: 0, maxWidth: '86%' }}>
                      <div className="neko-chat-head">
                        <span style={{ color: vis.nameColor }}>{name(e.model)}</span>
                        <span
                          className={`neko-chip ${vis.chipClass}`}
                          style={{ height: 18, fontSize: 10 }}
                        >
                          {e.role}
                        </span>
                        <span style={{ color: 'var(--fg-2)', fontWeight: 400 }}>
                          {clock(e.at)}
                        </span>
                      </div>
                      <div className={`neko-bubble ${vis.bubbleClass}`}>
                        <div>{e.note}</div>
                        {e.usage && (
                          <div className="neko-tool-pill">
                            <span>{tokens(e.usage)}</span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            <div className="rail-divider" style={{ margin: '14px 0 10px' }} />
            <div className="neko-sec-label">单独对话 · 不干预当前任务</div>
          </section>
        )}
        {task.team && <TeamReply task={task} />}
        {!chat.list.length && !task.team && (
          <div className="intro neko-fade" style={{ margin: '36px auto' }}>
            <div style={{ display: 'inline-flex', gap: 10, marginBottom: 10 }}>
              {coreView?<SpeakerAvatar speaker={model} interactive={false} size={50}/>:<>
              <ChibiAvatar
                character="neko"
                nekoVariant={task.nekoModel || 'carbon'}
                ring
                size={50}
              />
              <ChibiAvatar character="claude" ring size={50} />
              <ChibiAvatar character="gpt" ring size={50} /></>}
            </div>
            <h3 style={{ margin: '6px 0' }}>{coreView?'向 '+nameOf(model)+' 单独咨询':'想和猫猫、小克还是 GPT 姐姐聊点什么？'}</h3>
            <span style={{ color: 'var(--fg-2)', fontSize: 12.5 }}>
              {coreView?<>{canAmend?'需要改稿时，请使用下方的任务修改入口。':''}咨询单独计费，发送前请核对附带的历史和文件。</>:<>支持 <code>@</code> 引用项目文件、<code>Ctrl+V</code> 粘贴报错或 UI 截图。每位发言成员都有专属立绘头像喵 ✨</>}
            </span>
          </div>
        )}
        {chat.list.map((x, i) => {
          const isMine = x.name === '你';
          const spkKey = x.name === '工坊' ? '工坊' : x.model;
          const vis = resolveSpeakerVisual(spkKey, task.nekoModel || 'carbon');

          if (isMine) {
            return (
              <div key={i} className="neko-chat-row is-mine neko-fade">
                <div style={{ maxWidth: '80%' }}>
                  <div
                    className="neko-chat-head"
                    style={{ justifyContent: 'flex-end', color: 'var(--gold)' }}
                  >
                    <span>你 → {name(x.model)}</span>
                    {x.reasoningEffort && (
                      <span className="neko-chip c-lav" style={{ height: 18, fontSize: 10 }}>
                        {levels[x.reasoningEffort] || x.reasoningEffort}
                      </span>
                    )}
                    <span style={{ color: 'var(--fg-2)', fontWeight: 400 }}>{clock(x.at)}</span>
                  </div>
                  <div className="neko-bubble b-me">{x.text}</div>
                </div>
                <SpeakerAvatar speaker="user" size={32} className="mt-4" />
              </div>
            );
          }

          return (
            <div key={i} className="neko-chat-row neko-fade">
              <SpeakerAvatar
                speaker={spkKey}
                fallbackVariant={task.nekoModel || 'carbon'}
                size={32}
                className="mt-4"
              />
              <div style={{ minWidth: 0, maxWidth: '84%' }}>
                <div className="neko-chat-head">
                  <span style={{ color: vis.nameColor }}>{x.name}</span>
                  {x.reasoningEffort && (
                    <span className="neko-chip c-mute" style={{ height: 18, fontSize: 10 }}>
                      {levels[x.reasoningEffort] || x.reasoningEffort}
                    </span>
                  )}
                  <span style={{ color: 'var(--fg-2)', fontWeight: 400 }}>{clock(x.at)}</span>
                </div>
                <div className={`neko-bubble ${vis.bubbleClass}`}>
                  {x.cards && !x.failed ? <CardMessage scope={id+':'+x.at+':'+i} text={x.text} enabled={cards} saved={x.drafted} navigation={cardNavigation(x)}
                    busy={!!chat.pending} review={task.stage==='IN_REVIEW'?openReview:undefined}
                    onDraft={value=>{
                      const latest=get(id);
                      if (latest.pending || latest.list[i]!==x) return;
                      if (('\n'+draft+'\n').includes('\n'+value+'\n')) throw Error('答案已在草稿中。');
                      sendPick(id,value);
                      const list=latest.list.slice();
                      list[i]={...x,drafted:'已填入过草稿'};
                      set(id,{...latest,list});
                    }}/> : <div>{x.text}</div>}
                  {openPath && state?.project && state.project.files.filter(p=>x.text.includes(p)).map(path=>
                    <div className="ct-filters" key={path}>
                      <button type="button" onClick={()=>openPath(path,false)}>{path}</button>
                      {state.documents?.[path]!=null && <button type="button" onClick={()=>openPath(path,true)}>查看 Diff</button>}
                    </div>)}
                  {!!x.skills?.length && <small className="skill-receipt">已附加技能 · {x.skills.join('、')}</small>}
                  {(x.route || x.usage) && (
                    <div className="neko-tool-pill">
                      {x.route && <span>⚡ {x.route}</span>}
                      {x.usage && <span style={{ marginLeft: 'auto' }}>{tokens(x.usage)}</span>}
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        {chat.pending && chat.stream && (
          <ChatReply
            cards={cards&&cardMode!=='off'}
            task={id}
            stream={chat.stream}
            model={chat.list.at(-1)?.model}
            label={name(chat.list.at(-1)?.model)}
          />
        )}
        <div ref={end} />
      </div>
      <div className="composer">
        {cards&&<label>交互卡片 <select className="slim-select" value={cardMode} onChange={e=>setCardMode(e.target.value)}>
          <option value="auto">自动</option><option value="off">节能</option><option value="smart">智能</option><option value="rich">增强</option>
        </select></label>}
        {custom?<small>发送至 {nameOf(model)} · 兼容 API 单独计费</small>:<ContextWindowPopover
          catalog={pickerCatalog}
          model={model}
          directBailian={model === 'dsh' && mode !== 'harness' && !task.proxyPort}
          task={task}
          payload={payload}
          draft={draft}
          files={files}
          imagesCount={images.length}
          libraryItems={lib.selected}
          compact={compact}
          onToggleCompact={() => compress((v) => !v)}
          contextAttached={context}
          onToggleContext={() => attach((v) => !v)}
          lastModelUsage={lastModelUsage}
        />}
        {chat.loading&&<small role="status">正在读取本机对话…</small>}
        {task.legacyArchive&&<small>旧对话只读，请从原需求新建后继续讨论。</small>}
        {chat.error && <div>{chat.error}</div>}
        {refError && <small role="alert">{refError}</small>}
        {coreView&&<small className="consult-target">独立咨询 · 发给 {nameOf(model)} · {share?'跨模型':'本模型'}历史 {payload.raw} 条{payload.history.length<payload.raw?'（压缩为 '+payload.history.length+' 条）':''}{context?' · 附需求与 '+Math.max(0,payload.project.length-1)+' 条协作记录':' · 未附任务记录'} · 单独计费，不修改任务</small>}
        {coreView && <div className="discussion-actions">
          <small>切换咨询对象</small>
          {agentNames(coreView.task.orchestration).filter(a=>a==='dsh'||a==='codex'||a.startsWith('neko:')||a.startsWith('api-')).map(a=>{
            const target=a==='codex' ? DEFAULT_GPT_MODEL : a;
            return <button key={a} type="button" aria-pressed={a==='codex'?!custom&&family(model)==='GPT':model===target}
              onClick={()=>switchModel(target)} disabled={!!chat.pending}>@{nameOf(a)}</button>
          })}
          {canAmend && <button type="button" className="amend-open" disabled={!online || !!chat.pending}
            onClick={()=>{setNote(draft.trim());setNoteError('');amendDialog.current?.showModal()}}>{(state?.status==='awaiting_merge_approval'||state?.status==='needs_revision')?'请原成员修改':'补充到任务'}</button>}
        </div>}
        {canAmend && <dialog ref={amendDialog} className="amend-dialog">
          <h3>补充到任务 · 计划 v{state.planVersion+1}</h3>
          <textarea aria-label="补充需求" placeholder="这一次希望如何修改？" maxLength={4000} value={note} onChange={e=>setNote(e.target.value)}/>
          <p>重新执行以下步骤，保留原来的成员、文件范围与验收测试。请在交付时核对新增需求。</p>
          <ol>{state.plan?.nodes.map(n=><li key={n.id}>{n.goal}{n.writeScope.length>0 && <small>{n.writeScope.join(' · ')}</small>}</li>)}</ol>
          <p>任务调用上限 {state.policy.budgets.maxCalls}{maxCalls!==state.policy.budgets.maxCalls && ' → '+maxCalls} 次。审批后重新计时，费用和 Token 上限不变。</p>
          <p>提交后原候选保留在历史中。确认新计划前不会调用成员或写入文件。</p>
          {noteError && <p role="alert">{noteError}</p>}
          <footer><button type="button" className="btn-orca" onClick={()=>amendDialog.current?.close()}>取消</button>
            <button type="button" className="btn-orca btn-neko" disabled={!note.trim()||submitting} onClick={async()=>{
              setSubmitting(true);setNoteError('');
              try {
                await coreView.amend(note.trim(),maxCalls);
                if(note.trim()===draft.trim()) edit('');
                amendDialog.current?.close();
                showProgress?.();
              } catch(e){setNoteError(e instanceof Error?e.message:String(e))} finally{setSubmitting(false)}
            }}>生成待确认计划</button></footer>
        </dialog>}
        <RichInput
          lib={lib}
          taskId={id}
          text={draft}
          edit={edit}
          disabled={!!chat.pending||task.legacyArchive}
          images={images}
          setImages={(images) => updateDraft({ images })}
          files={files}
          removeFile={(p) => updateDraft({ files: files.filter((f) => f !== p) })}
          addFile={(p) => {
            if (files.length >= 100 && !files.includes(p)) {
              setRefError('最多引用 100 个文件');
              return false;
            }
            setRefError('');
            updateDraft({ files: [...new Set([...files, p])] });
            return true;
          }}
          maxLength={4000}
          rows={2}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          placeholder="发消息 · @文件 · Ctrl+V 贴图 · Shift+Enter 换行"
        />
        <div className="mini-row compose-actions">
          {custom ? <button type="button" disabled={!!chat.pending} className="btn-orca"
            onClick={()=>switchModel(DEFAULT_GPT_MODEL)}>切换到内置模型</button> : <ModelPicker
            catalog={pickerCatalog}
            model={model}
            onModel={switchModel}
            effort={effort}
            onEffort={setEffort}
            fishEffort={fishEffort}
            onFishEffort={setFishEffort}
            port={task.proxyPort}
            disabled={Boolean(chat.pending)}
            label="对话模型"
          />}
          {chat.pending ? (
            <button className="btn-orca ml-auto" onClick={() => chat.pending?.abort()}>
              <Square size={13} />
              停止
            </button>
          ) : (
            <button
              disabled={
                task.legacyArchive || !online || chat.loading ||
                lib.busy ||
                (!lib.ids.length && !draft.trim() && !images.length && !files.length)
              }
              className="btn-orca btn-neko ml-auto"
              onClick={send}
            >
              <Send size={13} />
              发送 ↵
            </button>
          )}
        </div>
        {model === 'dsh' && !task.proxyPort && (
          <label title="已输出内容或出现限额错误时不自动重发">
            大肥鱼通道{' '}
            <select
              className="slim-select"
              value={mode}
              onChange={(e) => setMode(e.target.value as typeof mode)}
            >
              <option value="auto">省券 · 有券直连，券尽暂停</option>
              <option value="switch">有券直连，券尽 DSH（可能付费）</option>
              <option value="direct">百炼直连</option>
              <option value="harness">DSH 优先</option>
            </select>
            <small>两条通道共用百炼，额度用尽后可能产生现金费用</small>
          </label>
        )}
        <details className="chat-scope">
          <summary>
            {coreView?'上下文估算含系统指令和工具说明，空对话也有开销':(share?'共享模型对话':'仅当前模型')+(context?' · 已附协作记录':'')+' · 最近 8 条'}
            <span>{coreView?'对话设置':'单独计费 · 对话设置'}</span>
          </summary>
        <label>
          <input type="checkbox" checked={context} onChange={(e) => attach(e.target.checked)} />
          附需求与最近 8 条协作记录{coreView&&context&&`（实际 ${Math.max(0,payload.project.length-1)} 条）`}
        </label>{' '}
        <label>
          <input type="checkbox" checked={share} onChange={(e) => relay(e.target.checked)} />
          共享其他模型的对话
        </label>
        <small>
          历史保存在本机，每次附带最近 8 条消息，默认仅限所选模型。对话单独计费，不占本轮协作预算。
        </small>
        </details>
      </div>
    </section>
  );
}
