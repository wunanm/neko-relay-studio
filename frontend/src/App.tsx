import {useRecycle,RecycleDialog,Remove} from './channels/RecycleBin';
import './choices.css';
import './WorkspaceFlow.css';
import { ErrorBoundary } from './components/ErrorBoundary';
import type { CoreView } from './components/CoreDesk';
import { CorePulse, CoreTerminal, discussionTask } from './components/CoreWorkbench';
import { presentFiles, core, nameOf, type Summary } from './services/core';

import { ExtensionCenter } from './components/ExtensionCenter';
import { SceneGallery, sceneFor, useSceneSelection } from './components/SceneGallery';
import { DEFAULT_GPT_MODEL } from './services/models';
import {rememberTerminal} from './services/terminalPosition';
import { appendLog, historyFor } from './services/logs';
import { LogCount } from './components/TerminalPane';
import React, { useCallback, useEffect, useState } from 'react';
import {
  Users, Columns2, SlidersHorizontal,
  Search,
  FolderOpen,
  MessageSquare,
  PanelLeft, PanelRight,
  FileDiff,
  FolderTree,
  Globe,
  Plus,
  RefreshCw,
  Terminal as TerminalIcon
} from 'lucide-react';
import {
  BackendHealth,
  DEFAULT_MODEL_CATALOG,
  InlineComment,
  ModelCatalog,
  NekoModelId,
  RelayTask,
  ReviewChecklistItem
} from './types/relay';
import { relayApi } from './services/api';
import { receiveFrame } from './components/LiveReply';
import { TerminalPane } from './components/TerminalPane';
import { ChibiAvatar, NekoEmpty, SpeakerAvatar, SceneContext } from './components/NekoIcons';
import { NekoRail } from './components/NekoRail';
import { ModelPicker } from './components/ModelPicker';
import { ChatCount, Discussion, Roster } from './components/Discussion';

const MaintenancePanel=React.lazy(()=>import('./components/MaintenancePanel').then(m=>({default:m.MaintenancePanel})));
const PhoneLink=React.lazy(()=>import('./components/PhoneLink').then(m=>({default:m.PhoneLink})));
const MemberCenter=React.lazy(()=>import('./components/MemberCenter').then(m=>({default:m.MemberCenter})));
const CoreDesk = React.lazy(() => import('./components/CoreDesk').then(m => ({ default: m.CoreDesk })));
const NewCommandModal = React.lazy(() => import('./components/NewCommandModal').then(m => ({ default: m.NewCommandModal })));
const DiffPane = React.lazy(() => import('./components/DiffPane').then(m => ({ default: m.DiffPane })));
const RelayPane = React.lazy(() => import('./components/RelayPane').then(m => ({ default: m.RelayPane })));
const PreviewPane = React.lazy(() => import('./components/PreviewPane').then(m => ({ default: m.PreviewPane })));

const AppShell=React.lazy(()=>import('./channels/AppShell'));
const CrewRoom=React.lazy(()=>import('./components/CrewRoom'));
type PaneTab = 'crew' | 'chat' | 'relay' | 'diff' | 'terminal' | 'files' | 'preview';

import {NEKO_SHORT,rowMeta,type TaskRow} from './components/taskRows';

export const App: React.FC = () => {
  const [linkedTask,linkConversation]=useState<string>();
  const [inbox,setInbox]=useState(()=>!!window.desktopAPI?.isDesktop||new URLSearchParams(location.search).has('channels'));
  const [worker,setWorker]=useState(false);
  const [health, setHealth] = useState<BackendHealth | null>(null);
  const [catalog, setCatalog] = useState<ModelCatalog>(DEFAULT_MODEL_CATALOG);
  const [tasks, setTasks] = useState<RelayTask[]>([]);
  const [lastTerminal]=useState(()=>localStorage.getItem('neko:last-terminal')||'');
  const [selectedId, setSelectedId] = useState<string>(()=>lastTerminal||localStorage.getItem('neko:last-task')||'');
  const [textTasks, setTextTasks] = useState<Summary[]>([]);
  // Mount on first use and keep the draft when the dialog closes.
  const [modalOpen, setModalOpen] = useState<boolean>();
  const [startGroup,groupFirst]=useState(false);
  useEffect(()=>{if(!inbox)groupFirst(false)},[inbox]);
  function newTask(){
    if(!isDesktopApp||worker){setModalOpen(true);return}
    linkConversation(undefined);groupFirst(true);setInbox(true)
  }
  const advancedTask=()=>isDesktopApp&&!worker?<button type="button" className="icon-tiny" aria-label="高级新建任务"
    title="高级新建任务 · 直接打开任务编辑器" onClick={()=>setModalOpen(true)}><SlidersHorizontal size={15}/></button>:null;

  const [starter,setStarter]=useState<{id?:string;page?:boolean}>();
  const [pluginDraft,setPluginDraft]=useState('');
  const [query, search] = useState('');
  const [scope, filter] = useState('全部');
  const [collapsed, collapse] = useState(() => window.matchMedia('(max-width: 1024px)').matches);
  const [folds, fold] = useState<string[]>([]);
  const [ratio, resize] = useState(() =>
    Math.min(68, Math.max(32, Number(localStorage.getItem('neko:split')) || 50))
  );
  const searchBox = React.useRef<HTMLInputElement>(null);
  useEffect(() => {
    localStorage.setItem('neko:split', String(ratio));
  }, [ratio]);
  useEffect(() => {
    const shortcuts = (event: KeyboardEvent) => {
      if (inbox || modalOpen || document.querySelector('[role="dialog"],dialog[open]') || !event.ctrlKey) return;
      if (event.key.toLowerCase() === 'k') {
        event.preventDefault();
        collapse(false);
        requestAnimationFrame(() => searchBox.current?.focus());
      }
      if (
        event.key.toLowerCase() === 'b' &&
        !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
      ) {
        event.preventDefault();
        collapse((c) => !c);
      }
    };
    window.addEventListener('keydown', shortcuts);
    return () => window.removeEventListener('keydown', shortcuts);
  }, [modalOpen,inbox]);
  const project = (dir = '') => /[/\\]text-spaces[/\\]/.test(dir)?'独立文本空间':dir.split(/[\\/]/).filter(Boolean).at(-1) || dir || '未分组';
  const bin=useRecycle(!!health?.ok&&!worker);
  const extensionButton=React.useRef<HTMLButtonElement>(null);
  const rows = React.useMemo(() => [...tasks, ...textTasks].filter(t=>!bin.removed.has(t.id)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [tasks, textTasks,bin.removed]);
  const [bodySearch,setBodySearch]=useState(false);
  const [matches,setMatches]=useState<Map<string,{source:string;snippet:string}>>(new Map());
  const [searchStatus,setSearchStatus]=useState('');
  const [saved,markSaved]=useState<string[]>(()=>{try{const ids=JSON.parse(localStorage.getItem('neko:archived')||'[]');return Array.isArray(ids)?ids:[]}catch{return []}});
  useEffect(()=>{
    const screen=window.matchMedia('(max-width: 1024px)');
    const resize=()=>collapse(screen.matches);
    screen.addEventListener('change',resize);
    return ()=>screen.removeEventListener('change',resize);
  },[]);
  const revision=rows[0]?.updatedAt;
  useEffect(()=>{
    setMatches(new Map());setSearchStatus('');
    if(!bodySearch||!query.trim())return;
    let stale=false;
    setSearchStatus('正在检索…');
    const timer=setTimeout(()=>core.searchText(query.trim()).then(r=>{
      if(!stale){setMatches(new Map(r.matches.map(m=>[m.id,m])));setSearchStatus('')}
    }).catch(()=>{if(!stale)setSearchStatus('正文检索失败，请检查连接或缩短关键词。')}),220);
    return ()=>{stale=true;clearTimeout(timer)};
  },[query,bodySearch,revision]);
  const groups = new Map<string, TaskRow[]>();
  for (const t of rows) {
    const archived = 'status' in t ? ['completed', 'cancelled','rejected'].includes(t.status) : t.stage === 'APPROVED';
    if ((scope === '活动' && (archived||saved.includes(t.id))) ||
        (scope==='已完成' && ('status' in t?t.status!=='completed':t.stage!=='APPROVED')) ||
        (scope==='我归档的' && !saved.includes(t.id)))continue;
    if (query) {
      const members = 'status' in t ? t.teamIds??[t.author, t.reviewer].filter(Boolean) as string[] : t.team?.members ?? [];
      if (!matches.has(t.id) && ![t.title, t.workspacePath, t.id, ...members, ...members.map(nameOf)]
        .join(' ').toLowerCase().includes(query.trim().toLowerCase())) continue;
    }
    const group=/[/\\]text-spaces[/\\]/.test(t.workspacePath)?'独立文本空间':t.workspacePath;
    const existing = groups.get(group) || [];
    existing.push(t);
    groups.set(group, existing);
  }
  const [checking, setChecking] = useState(true);

  // Orca 极简分屏状态：单屏或左右双屏，各自独立标签与独立赛道视角
  const [fileTarget, focusFile] = useState<{ task: string; lane: string | null; path: string; attemptId?: string }>();
  const [rail,showRail]=useState(false);
  const [splitOpen, setSplitOpen] = useState<boolean>(false);
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 760px)');
    const singlePane = () => { if (narrow.matches) setSplitOpen(false); };
    narrow.addEventListener('change', singlePane);
    return () => narrow.removeEventListener('change', singlePane);
  }, []);
  const [leftTab, setLeftTab] = useState<PaneTab>(lastTerminal?'terminal':'relay');
  const [rightTab, setRightTab] = useState<PaneTab>('diff');
  const [leftLaneId, setLeftLaneId] = useState<string | null>(null);
  const [rightLaneId, setRightLaneId] = useState<string | null>(null);

  const [commentsByTask, setCommentsByTask] = useState<Record<string, InlineComment[]>>({});

  const backendOnline = Boolean(health?.ok);
  const [stream,setStream]=useState({ready:false,epoch:0});
  const seenBackend=React.useRef(false);
  const bridge = health?.bridges.neko;
  const configured = Boolean(bridge?.configured ?? bridge?.connected);
  const isDesktopApp = Boolean(typeof window !== 'undefined' && window.desktopAPI?.isDesktop);
  const refreshing = React.useRef(false);

  const historyVersion = React.useRef(0);
  const knownTextTasks = React.useRef(new Set<string>());
  const refreshTextTasks = useCallback(async () => {
    const version = ++historyVersion.current;
    try {
      const list = await core.history();
      if (version !== historyVersion.current) return;
      knownTextTasks.current = new Set(list.tasks.map(t => t.id));
      setTextTasks(prev=>{
        const prior=new Map(prev.map(t=>[t.id,t]));
        return list.tasks.map(t=>{const existing=prior.get(t.id);return existing&&existing.updatedAt>t.updatedAt?existing:t});
      });
    } catch {
      // Older backends can still run project tasks.
    }
  }, []);

  const syncTextTask = useCallback((id: string, status: string, updatedAt: string,
    members?: Pick<Summary, 'author' | 'reviewer' | 'teamIds'>) => {
    if (!knownTextTasks.current.has(id) || status === 'awaiting_approval') {
      void refreshTextTasks();
      return;
    }
    setTextTasks(prev => prev.map(t => t.id === id && t.updatedAt < updatedAt ? { ...t, ...members, status, updatedAt } : t));
  }, [refreshTextTasks]);

  const refreshAll = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    setChecking(true);
    try {
      const h = await relayApi.checkHealth();
      const online = Boolean(h?.ok);
      if (online){seenBackend.current=true;setWorker(!!h?.worker)}
      if (!online && (isDesktopApp||seenBackend.current)) {
        setStream(old=>({...old,ready:false}));
        setHealth(null);
        return;
      }
      const [list, models] = await Promise.all([
        relayApi.listTasks(online),
        relayApi.getModelCatalog(online),
        online && refreshTextTasks()
      ]);
      setHealth(h);
      setCatalog(models);
      setTasks(list);
    } catch {
      setHealth(null);
    } finally {
      refreshing.current = false;
      setChecking(false);
    }
  }, [isDesktopApp, refreshTextTasks]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!backendOnline) {
      if (!isDesktopApp&&!seenBackend.current) return;
      const recover=()=>void refreshAll();
      const retry = window.setInterval(recover, 5000);
      window.addEventListener('online',recover);
      return () => {window.clearInterval(retry);window.removeEventListener('online',recover)};
    }
    let disposed = false;
    const timer = window.setInterval(async () => {
      const next = await relayApi.checkHealth();
      if (!disposed && next?.ok) setHealth(next);
      if (!disposed && !next?.ok) void refreshAll();
    }, 15000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [backendOnline, refreshAll]);

  const scenes = useSceneSelection();
  const selected = rows.find(t => t.id === selectedId) ?? rows[0];
  const activeTask = selected && 'stage' in selected ? selected : undefined;
  const activeText = selected && 'status' in selected ? selected : undefined;
  useEffect(()=>{
    if(selected&&!activeText){
      setLeftTab(tab=>tab==='crew'?'relay':tab);
      setRightTab(tab=>tab==='crew'?'diff':tab);
    }
  },[selected?.id,activeText?.id]);
  useEffect(()=>{
    if(!selected||checking)return;
    if(selected.id===selectedId)try{localStorage.setItem('neko:last-task',selected.id)}catch{}
    rememberTerminal(activeText&&leftTab==='terminal'?activeText.id:'');
  },[activeText?.id,selected?.id,selectedId,checking,leftTab]);
  useEffect(() => {
    if (!checking && selected && selected.id !== selectedId) setSelectedId(selected.id);
  }, [checking, selected?.id, selectedId]);
  const locked =
    !!activeTask?.team ||
    activeTask?.stage === 'APPROVED' ||
    activeTask?.stage === 'SELECT_LANE' ||
    activeTask?.codexRunning ||
    activeTask?.lanes?.some((l) => l.status === 'RUNNING');
  useEffect(() => {
    setLeftLaneId(null);
    setRightLaneId(null);
  }, [activeTask?.id]);

  useEffect(() => {
    if (!backendOnline || !activeTask) return;
    void relayApi
      .getLogs(true, activeTask.id)
      .then(historyFor(activeTask.id))
      .catch(() => {});
  }, [backendOnline, activeTask?.id]);

  useEffect(() => {
    if (!backendOnline) return;
    return relayApi.subscribeEvents(
      (updatedTask) => {
        setTasks((prev) => {
          const exists = prev.some((t) => t.id === updatedTask.id);
          if (!exists) return [updatedTask, ...prev];
          return prev.map((t) =>
            t.id === updatedTask.id && t.updatedAt <= updatedTask.updatedAt ? updatedTask : t
          );
        });
      },
      appendLog,
      receiveFrame,
      syncTextTask,
      refreshTextTasks,
      ready=>setStream(old=>({ready,epoch:old.epoch+Number(ready)}))
    );
  }, [backendOnline, syncTextTask, refreshTextTasks]);

  const upsertTask = (updated: RelayTask) => {
    setTasks((prev) => {
      const exists = prev.some((t) => t.id === updated.id);
      if (!exists) return [updated, ...prev];
      return prev.map((t) => (t.id === updated.id && t.updatedAt <= updated.updatedAt ? updated : t));
    });
    setSelectedId(updated.id);
  };

  const taskComments = selected ? commentsByTask[selected.id] || [] : [];

  const legacyTask = activeTask;
  const renderPaneContent = (
    tab: PaneTab,
    laneId: string | null,
    setLaneId: (id: string | null) => void,
    view?: CoreView
  ) => {
    if(tab==='crew'&&!view)tab='chat';
    if(view&&tab==='crew')return <CrewRoom key={view.task.id} view={view} online={backendOnline}
      draftTask={text=>{setPluginDraft(text);setModalOpen(true)}} go={where=>{
        const left=setLaneId===setLeftLaneId;
        const next=where==='diff'?'diff':'relay';
        if(splitOpen){
          if((left?rightTab:leftTab)!==next)(left?setRightTab:setLeftTab)(next);
        }else setLeftTab(next);
        if(next==='diff'){view.selectMember('');return}
        requestAnimationFrame(()=>{
          const desk=document.querySelector<HTMLElement>('.core-desk');
          const el=desk?.querySelector<HTMLElement>(where==='result'?'.text-result':'[data-step="'+where+'"]');
          el?.focus({preventScroll:true});el?.scrollIntoView({block:'center'});
        });
      }}/>;
    if (view && tab === 'relay') return view.progress((who,step,file,attempt)=>{
      const go=splitOpen&&setLaneId===setLeftLaneId?setRightTab:setLeftTab;
      view.selectMember(who);
      if(file){
        focusFile({task:view.task.id,lane:null,path:file,attemptId:attempt});
        go('diff');
      }else{
        view.position.terminal='watch';
        view.position.focus=who;
        view.position.step=step;
        view.position.request=(view.position.request??0)+1;
        go('terminal');
      }
    });
    if (view && tab === 'terminal') return <CoreTerminal key={view.position.request} view={view} online={backendOnline}
      openDiff={openCoreDiff} openFile={path=>openCoreDiff(path,undefined,'files')} openEvidence={()=>{
        (setLaneId===setRightLaneId?setRightTab:setLeftTab)('relay');
        requestAnimationFrame(()=>document.querySelector('.core-captures')?.scrollIntoView({block:'center'}));
      }}/>;
    const activeTask = view ? discussionTask(view.task) : legacyTask;
    if (!activeTask) return null;
    if (view) laneId = null;
    const lanes = activeTask.lanes || [];

    if (tab === 'chat')
      return (
        <Discussion coreView={view} openPath={view?(path,diff)=>{
            view.selectMember('');
            focusFile({task:activeTask.id,lane:null,path});
            (splitOpen && setLaneId===setLeftLaneId?setRightTab:setLeftTab)(diff?'diff':'files');
          }:undefined} showProgress={()=>(setLaneId===setRightLaneId?setRightTab:setLeftTab)('relay')} key={activeTask.id} task={activeTask} catalog={catalog} online={backendOnline}
          openReview={()=>{
            (setLaneId===setRightLaneId?setRightTab:setLeftTab)('relay');
            requestAnimationFrame(()=>document.querySelector('.card-review')?.scrollIntoView({block:'center'}));
          }}/>
      );
    if (tab === 'relay') {
      return (
        <RelayPane
          key={activeTask.id}
          task={activeTask}
          nekoConfigured={configured}
          catalog={catalog}
          backendOnline={backendOnline}
          inlineComments={taskComments}
          onCompleteNeko={async (summary, needsFrontend) => {
            const updated = await relayApi.completeNekoStage(backendOnline, activeTask.id, {
              nekoSummary: summary,
              needsFrontend
            });
            upsertTask(updated);
          }}
          onHandoffToGpt={async (target, prompt) => {
            const updated = await relayApi.handoffToGpt(backendOnline, activeTask.id, target, prompt);
            upsertTask(updated);
            if (target === 'codex') {
              setSplitOpen(true);
              setRightTab('terminal');
            }
          }}
          onResume={async (model, port, fishReasoningEffort) =>
            upsertTask(
              await relayApi.resumeTeam(
                activeTask.id,
                activeTask.updatedAt,
                model,
                port,
                fishReasoningEffort
              )
            )
          }
          onCancel={async () =>
            upsertTask(await relayApi.cancelDispatch(activeTask.id, activeTask.updatedAt))
          }
          onLaunchFanout={async (laneSpecs) => {
            setLeftLaneId(null);
            setRightLaneId(null);
            const updated = await relayApi.launchFanoutLanes(backendOnline, activeTask.id, laneSpecs);
            upsertTask(updated);
            setSplitOpen(true);
            setRightTab('terminal');
          }}
          onAdoptLane={async (targetLaneId) => {
            const updated = await relayApi.adoptLane(backendOnline, activeTask.id, targetLaneId);
            upsertTask(updated);
          }}
          openFile={(lane, path) => {
            focusFile({ task: activeTask.id, lane, path });
            setSplitOpen(true);
            if (setLaneId === setLeftLaneId) {
              setRightLaneId(lane);
              setRightTab('diff');
            } else {
              setLeftLaneId(lane);
              setLeftTab('diff');
            }
          }}
          onOpenLaneDiff={(targetLaneId) => {
            focusFile(undefined);
            if (splitOpen) {
              setRightTab('diff');
              setRightLaneId(targetLaneId);
            } else {
              setLeftTab('diff');
              setLeftLaneId(targetLaneId);
            }
          }}
          onApplyGpt={async (raw, summary) => {
            const res = await relayApi.applyGptResponse(backendOnline, activeTask.id, raw, summary);
            upsertTask(res.task);
          }}
          onSubmitReview={async (
            decision: 'approve' | 'reject_to_neko' | 'reject_to_gpt',
            note: string,
            checklist: ReviewChecklistItem[]
          ) => {
            const updated = await relayApi.submitReview(
              backendOnline,
              activeTask.id,
              decision,
              note,
              checklist,
              taskComments,
              activeTask.updatedAt
            );
            upsertTask(updated);
            if (decision !== 'approve') {
              setCommentsByTask((prev) => ({ ...prev, [activeTask.id]: [] }));
            }
          }}
        />
      );
    }

    if (tab === 'diff') {
      return (
        <DiffPane
          key={JSON.stringify([activeTask.id, laneId])}
          updatedAt={activeTask.updatedAt}
          coreTask={view?.task} coreMember={view?.member}
          onDiscuss={view ? () => {
            if (!splitOpen || setLaneId === setRightLaneId) setLeftTab('chat');
            else setRightTab('chat');
          } : undefined}
          target={
            fileTarget?.task === activeTask.id && fileTarget.lane === laneId ? fileTarget : undefined
          }
          stage={view && activeTask.stage !== 'APPROVED' ? 'CORE' :
            activeTask.team && activeTask.stage === 'IN_REVIEW' ? 'TEAM_REVIEW' : activeTask.stage}
          taskId={activeTask.id}
          backendOnline={backendOnline}
          lanes={lanes}
          selectedLaneId={laneId}
          onSelectLane={setLaneId}
          comments={taskComments}
          onAddComment={(c) =>
            setCommentsByTask((prev) => ({
              ...prev,
              [activeTask.id]: [...(prev[activeTask.id] || []), c]
            }))
          }
          onRemoveComment={(cid) =>
            setCommentsByTask((prev) => ({
              ...prev,
              [activeTask.id]: (prev[activeTask.id] || []).filter((x) => x.id !== cid)
            }))
          }
          onAdoptLane={async (targetLaneId) => {
            const updated = await relayApi.adoptLane(backendOnline, activeTask.id, targetLaneId);
            upsertTask(updated);
            setLaneId(null);
          }}
          onSendFeedback={async (decision) => {
            const updated = await relayApi.submitReview(
              backendOnline,
              activeTask.id,
              decision,
              '请根据代码行级批注修复对应位置。',
              activeTask.reviewChecklist,
              taskComments,
              activeTask.updatedAt
            );
            upsertTask(updated);
            setCommentsByTask((prev) => ({ ...prev, [activeTask.id]: [] }));
            setLeftTab('relay');
          }}
        />
      );
    }

    if (tab === 'terminal') {
      return (
        <TerminalPane
          key={JSON.stringify([activeTask.id, laneId])}
          taskId={activeTask.id}
          lanes={lanes}
          selectedLaneId={laneId}
          onSelectLane={setLaneId}
        />
      );
    }

    if (tab === 'files') {
      return (
        <PreviewPane
          mode="files" taskFiles={view?.task.orchestration.project ? presentFiles(view.task.orchestration.documents) : undefined}
          delivered={view?.task.orchestration.status==='completed'} focusPath={view && fileTarget?.task===activeTask.id?fileTarget.path:undefined}
          key={JSON.stringify([activeTask.id, laneId])}
          taskId={activeTask.id}
          backendOnline={backendOnline}
          lanes={lanes}
          selectedLaneId={laneId}
          onSelectLane={setLaneId}
          artifacts={activeTask.artifacts}
          onReadFile={(p) => relayApi.readWorkspaceFile(backendOnline, activeTask.id, p, laneId)}
        />
      );
    }

    return (
      <PreviewPane
        mode="browser"
        previewPaths={view?.task.orchestration.project ? [...view.task.orchestration.project.files,...view.task.orchestration.project.references] : undefined}
        taskFiles={view ? presentFiles({...view.task.orchestration.project?.source,...view.task.orchestration.documents}):undefined}
        delivered={view?.task.orchestration.status==='completed'}
        key={JSON.stringify([activeTask.id, laneId])}
        showChat={() => {
          if (view && window.matchMedia('(max-width: 760px)').matches) { setLeftTab('chat'); return; }
          setSplitOpen(true);
          if (setLaneId === setLeftLaneId) setRightTab('chat');
          else setLeftTab('chat');
        }}
        taskId={activeTask.id}
        backendOnline={backendOnline}
        lanes={lanes}
        selectedLaneId={laneId}
        onSelectLane={setLaneId}
        artifacts={activeTask.artifacts}
        onReadFile={(p) => relayApi.readWorkspaceFile(backendOnline, activeTask.id, p, laneId)}
      />
    );
  };

  const renderTabButtons = (active: PaneTab, onSelect: (t: PaneTab) => void) => {
    const diffBadge =
      taskComments.length > 0
        ? taskComments.length
        : activeTask?.artifacts?.length || 0;
    return (
      <div className="pane-tabs">
        <button
          type="button"
          className={active === 'relay' ? 'is-active' : ''}
          onClick={() => onSelect('relay')}
        >
          <span aria-hidden="true" style={{ color: active === 'relay' ? 'var(--pink)' : undefined }}>✦</span> {activeText ? '进度' : '编排'}
        </button>
        <button
          type="button"
          className={active === 'chat' ? 'is-active' : ''}
          onClick={() => onSelect('chat')}
        >
          <MessageSquare size={13} /> {activeText&&isDesktopApp?'项目咨询':'对话'}
          {selected && <ChatCount id={selected.id} />}
        </button>
        <button
          type="button"
          className={active === 'diff' ? 'is-active' : ''}
          onClick={() => onSelect('diff')}
        >
          <FileDiff size={13} /> Diff
          {diffBadge > 0 && <em className="tiny-badge">{diffBadge}</em>}
        </button>
        <button
          type="button"
          className={active === 'terminal' ? 'is-active' : ''}
          onClick={() => onSelect('terminal')}
        >
          <TerminalIcon size={13} /> 终端
          {activeTask && <LogCount id={activeTask.id} />}
        </button>
        <button
          type="button"
          className={active === 'files' ? 'is-active' : ''}
          onClick={() => onSelect('files')}
        >
          <FolderTree size={13} /> 文件
        </button>
        <button
          type="button"
          className={active === 'preview' ? 'is-active' : ''}
          onClick={() => onSelect('preview')}
        >
          <Globe size={13} /> 预览
        </button>
        {activeText&&!health?.worker&&!isDesktopApp&&<button type="button" className={'crew-tab'+(active==='crew'?' is-active':'')} onClick={()=>onSelect('crew')}>
          <Users size={14}/> {isDesktopApp?'回到会话':'工友群'}
        </button>}
      </div>
    );
  };

  function openCoreDiff(path: string, attemptId?:string, tab:PaneTab='diff') {
    if (!activeText) return;
    focusFile({ task: activeText.id, lane: null, path, attemptId });
    if (splitOpen && leftTab === 'terminal') setRightTab(tab);
    else setLeftTab(tab);
  }

  function workspace(view?: CoreView) {
    const hideRail=splitOpen||leftTab==='crew'||!!view&&!rail&&['relay','terminal','diff'].includes(leftTab);
    const choose = (side: 'left' | 'right', tab: PaneTab) => {
      const left = side === 'left';
      if (view && splitOpen && tab === (left ? rightTab : leftTab)) {
        (left ? setRightTab : setLeftTab)(left ? leftTab : rightTab);
      }
      (left ? setLeftTab : setRightTab)(tab);
    };
    return (
    <>
      {view && <CorePulse view={view} showLedger={()=>{
        if(leftTab!=='relay'&&(!splitOpen||rightTab!=='relay'))choose('left','relay');
        requestAnimationFrame(()=>{
          const el=document.querySelector<HTMLElement>('.core-desk [data-step="ledger"]');
          const panel=el?.querySelector('details');
          if(panel)panel.open=true;
          el?.focus();el?.scrollIntoView({block:'start'});
        });
      }} showLog={() => {
        view.position.terminal='log';view.position.request=(view.position.request??0)+1;
        if (leftTab !== 'terminal') choose(splitOpen ? 'right' : 'left', 'terminal');
      }}/>}
      {!splitOpen && <div className="pane-tabbar">{renderTabButtons(leftTab, tab => choose('left', tab))}{view&&['relay','terminal','diff'].includes(leftTab)&&<button type="button" aria-label="团队侧栏" aria-pressed={rail} title="团队侧栏" className="lb-rail" onClick={()=>showRail(v=>!v)}><PanelRight size={15}/></button>}</div>}
      {/* 主体：单屏带右侧 292px 双姝状态栏，双屏自动收起右侧栏让出全宽 */}
      <div className={`neko-workspace-shell ${hideRail ? 'no-rail' : ''}`}>
        <div
          style={
            splitOpen
              ? { gridTemplateColumns: ratio + 'fr 6px ' + (100 - ratio) + 'fr' }
              : undefined
          }
          className={`panes-grid ${splitOpen ? 'is-split' : 'is-single'}`}
        >
          <div className="orca-pane">
            {splitOpen && <div className="pane-tabbar">{renderTabButtons(leftTab, tab => choose('left', tab))}</div>}
            <div className="pane-body">
              <SceneContext.Provider value={sceneFor(scenes.choice, activeTask, leftLaneId)}>
                <ErrorBoundary><React.Suspense fallback={<p role="status">正在加载面板…</p>}>
                  {renderPaneContent(leftTab, leftLaneId, setLeftLaneId, view)}
                </React.Suspense></ErrorBoundary>
              </SceneContext.Provider>
            </div>
          </div>

          {splitOpen && (
            <div
              role="separator"
              tabIndex={0}
              aria-label="调整分屏比例"
              aria-orientation="vertical"
              aria-valuemin={32}
              aria-valuemax={68}
              aria-valuenow={Math.round(ratio)}
              className="split-grip"
              onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  const r = e.currentTarget.parentElement!.getBoundingClientRect();
                  resize(Math.max(32, Math.min(68, (100 * (e.clientX - r.left)) / r.width)));
                }
              }}
              onDoubleClick={() => resize(50)}
              onKeyDown={(e) => {
                if (['ArrowLeft', 'ArrowRight'].includes(e.key))
                  resize(
                    Math.max(32, Math.min(68, ratio + (e.key === 'ArrowLeft' ? -2 : 2)))
                  );
              }}
            />
          )}
          {splitOpen && (
            <div className="orca-pane border-l">
              <div className="pane-tabbar right-tabs">
                <select
                  aria-label="右侧面板"
                  className="slim-select compact-tabs"
                  value={rightTab}
                  onChange={(e) => choose('right', e.target.value as PaneTab)}
                >
                  {Object.entries({
                    relay: view ? '✦ 进度' : '✦ 编排',
                    ...(view&&!health?.worker&&{crew:'工友群'}),
                    chat: '💬 对话',
                    diff: '± Diff',
                    terminal: '›_ 终端',
                    files: '▤ 文件',
                    preview: '◎ 预览'
                  }).map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
                {renderTabButtons(rightTab, tab => choose('right', tab))}
              </div>
              <div className="pane-body">
                <SceneContext.Provider value={sceneFor(scenes.choice, activeTask, rightLaneId)}>
                <ErrorBoundary><React.Suspense fallback={<p role="status">正在加载面板…</p>}>
                  {renderPaneContent(rightTab, rightLaneId, setRightLaneId, view)}
                </React.Suspense></ErrorBoundary>
              </SceneContext.Provider>
              </div>
            </div>
          )}
        </div>

        {!hideRail && (view || activeTask) && <NekoRail task={view ? discussionTask(view.task) : activeTask!} coreTask={view?.task} backendOnline={backendOnline} />}
      </div>
    </>
    );
  }

  const activeChip = selected && rowMeta(selected).chip;
  function revealTask() {
    search('');
    filter('全部');
    fold([]);
  }

  return (
    <div className={`orca-app-root ${isDesktopApp ? 'is-desktop' : ''}`}>
      {isDesktopApp && (
        <div className="desktop-titlebar">
          <div className="desktop-titlebar-brand">
            <img src="/sprites/star-gem.webp" alt="Logo" className="tiny-gem" />
            <span>neko</span>
            {!inbox&&!worker&&<button className={activeText?"desktop-tag crew-tab":"desktop-tag"} style={{WebkitAppRegion:'no-drag',cursor:'pointer',color:'var(--lav)',border:'1px solid var(--line-strong)',fontSize:12} as React.CSSProperties} onClick={()=>{linkConversation(activeText?.id);setInbox(true)}}>{activeText?"回到会话":"返回消息"}</button>}
            <span className="crumb">{inbox?'消息':selected && project(selected.workspacePath)}</span>
          </div>
          {window.desktopAPI&&<ErrorBoundary><React.Suspense fallback={null}>
          <PhoneLink task={activeText}/>
          <MaintenancePanel/>
          </React.Suspense></ErrorBoundary>}
        </div>
      )}
      {!worker&&inbox&&<ErrorBoundary dismiss={()=>setInbox(false)}><React.Suspense fallback={<p>正在打开消息…</p>}>
        <AppShell progressPanel={id=><CoreDesk key={id} id={id} online={backendOnline} stream={stream}
          updatedAt={textTasks.find(t=>t.id===id)?.updatedAt??''} onSync={syncTextTask}
          onPreview={()=>{setSelectedId(id);revealTask();setLeftTab('preview');setSplitOpen(false);setInbox(false)}}
          render={view=>view.progress((who,_step,file,attempt)=>{
            setSelectedId(id);revealTask();setSplitOpen(false);view.selectMember(who);
            if(file)focusFile({task:id,lane:null,path:file,attemptId:attempt});
            setLeftTab(file?'diff':'terminal');setInbox(false);
          })}/>} bin={bin} library={rows} extensions={()=>extensionButton.current?.click()} startGroup={startGroup} history={textTasks.filter(t=>!bin.removed.has(t.id))} linkedTask={linkedTask} online={backendOnline} catalog={catalog} visible={inbox}
          created={created=>{
            ++historyVersion.current;
            knownTextTasks.current.add(created.id);
            setTextTasks(old=>[created,...old.filter(t=>t.id!==created.id)]);
            setSelectedId(created.id);revealTask();setLeftTab('relay');setSplitOpen(false);setInbox(false);
          }}
          desk={(id,tab='relay')=>{
            if(id){setSelectedId(id);revealTask();setLeftTab(tab);setSplitOpen(false);void refreshTextTasks()}
            linkConversation(undefined);setInbox(false)
          }}/>
      </React.Suspense></ErrorBoundary>}
      <RecycleDialog bin={bin}/>
      <div style={inbox&&!worker?{display:'none'}:undefined} className={'orca-ide' + (collapsed && selected ? ' compact-nav' : '')}>
        {/* 左侧极简任务边栏 (232px) */}
        <aside className="orca-sidebar">
          <div className="sidebar-brand">
            <div className="brand-left">
              <img src="/sprites/star-gem.webp" alt="Logo" className="tiny-gem" />
              <span>neko</span>
            </div>
            <button
              type="button"
              className="btn-orca btn-orca-primary"
              onClick={newTask}
            >
              <Plus size={13} /> 新建
            </button>
            {advancedTask()}
          </div>

          {!worker&&!isDesktopApp&&<button className="btn-orca" onClick={()=>setInbox(true)}>消息与工友</button>}
          <label className="nav-search">
            <Search size={14} />
            <input
              placeholder="搜索项目或任务"
              ref={searchBox}
              value={query}
              onChange={(e) => search(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') search('');
                if (e.key === 'Enter') {
                  const first = [...groups.values()][0]?.[0];
                  if (first) setSelectedId(first.id);
                }
              }}
            />
            <kbd>Ctrl K</kbd>
          </label>
          <div className="nav-scope">
            {['全部', '活动', '已完成', '我归档的'].map((name) => (
              <button key={name} aria-pressed={name === scope} onClick={() => filter(name)}>
                {name}
              </button>
            ))}
          </div>
          <label className="body-search"><input type="checkbox" checked={bodySearch} onChange={e=>setBodySearch(e.target.checked)}/>含需求、交付与群消息</label>
          {searchStatus&&<small role="status">{searchStatus}</small>}
          {!worker&&<button className="bin-open" onClick={bin.open}>回收站 · {bin.items.length}</button>}
          <div className="sidebar-tasks">
            {!groups.size && !searchStatus && <div className="nav-empty">{scope==='我归档的'&&!saved.length?'还没有手动归档的任务。选中任务后可在列表中归档。':rows.length?'没有匹配的任务':'还没有任务'}</div>}
            {[...groups].map(([dir, items]) => (
              <div className="nav-group" key={dir}><div className="bin-row">
                <button
                  className="project-switch"
                  title={dir}
                  aria-expanded={!folds.includes(dir) || !!query}
                  onClick={() =>
                    fold((f) => (f.includes(dir) ? f.filter((x) => x !== dir) : [...f, dir]))
                  }
                >
                  <FolderOpen size={14} />
                  <span>{project(dir)}</span>
                  <small>{items.length}</small>
                </button>
                {!worker&&dir&&dir!=='独立文本空间'&&<Remove title={'删除项目 '+dir} run={()=>bin.remove('project',rows.filter(t=>t.workspacePath===dir).map(t=>t.id),dir,dir)}/>}</div>
                {(!folds.includes(dir) || query) &&
                  items.map((t) => {
                    const { chip, members, summary, laneCount } = rowMeta(t);
                    const isSelected = t.id === selected?.id;
                    const match=bodySearch&&query.trim()?matches.get(t.id):undefined;
                    return (
                      <div key={t.id} className="nav-task">
                      <button
                        type="button"
                        className={`orca-task-row ${isSelected ? 'is-selected' : ''}`}
                        onClick={() => {
                          setSelectedId(t.id);
                          if(match?.source==='工友群'){setLeftTab('crew');if(rightTab==='crew')setRightTab('diff')}
                        }}
                      >
                        <div className="row-line-1">
                          <span className="row-title">{t.title}</span>
                        </div>
                        <div className="row-line-2" style={{ alignItems: 'center', gap: 7 }}>
                          <span className="avatar-stack" title={members.join(' · ')}>
                            {members.slice(0, 3).map(member => (
                              <SpeakerAvatar key={member} speaker={member} fallbackVariant={'stage' in t ? t.nekoModel : undefined}
                                ring={isSelected} interactive={false} size={20} />
                            ))}
                          </span>
                          <span className="task-models" title={summary}>
                            {summary}{laneCount > 1 ? ' · ' + laneCount + '道' : ''}
                          </span>
                          <span className={`neko-chip ${chip.cls}`} style={{ height: 20, padding: '0 7px', fontSize: 10.5 }}>
                            {chip.pulse && <i className="neko-dot neko-pulse" />}
                            {chip.text}
                          </span>
                        </div>
                        {match&&<small className="nav-snippet">{match.source} · {match.snippet}</small>}
                      </button>
                      {isSelected&&<div className="bin-row"><button className="archive-action" title={t.title} onClick={()=>{
                        const ids=saved.includes(t.id)?saved.filter(id=>id!==t.id):[...saved,t.id];
                        try{localStorage.setItem('neko:archived',JSON.stringify(ids));markSaved(ids)}catch{setSearchStatus('保存归档失败')}
                      }}>{saved.includes(t.id)?'取消归档':'归档'} · {t.title}</button>{!worker&&<Remove title={'删除任务 '+t.title} run={()=>bin.remove('task',[t.id],t.title)}/>}</div>}
                      </div>
                    );
                  })}
              </div>
            ))}
          </div>

          <ErrorBoundary><React.Suspense fallback={null}><MemberCenter ready={backendOnline&&!checking} empty={!rows.length} start={(id,page)=>{setStarter({id,page});setModalOpen(true)}}/></React.Suspense></ErrorBoundary>
          <ExtensionCenter launcher={extensionButton} tasks={rows} activeId={inbox?undefined:selected?.id}
            draft={text=>{setInbox(false);setPluginDraft(text);setModalOpen(true)}} />
          <SceneGallery {...scenes} current={sceneFor("auto",activeTask)} />
          <div className="sidebar-status-card">
            <div className="sidebar-status-row">
              <i
                className="neko-dot"
                style={{ color: backendOnline ? 'var(--ok)' : 'var(--bad)' }}
              />
              <span>
                {backendOnline ? worker?'远程工作机在线':'本地后端在线' : (isDesktopApp||seenBackend.current) ? '正在重连后端' : '离线预览沙盒'}
              </span>
              <button
                type="button"
                className="icon-tiny ml-auto"
                onClick={refreshAll}
                title="重连后端并刷新任务"
              >
                <RefreshCw size={12} className={checking ? 'spin' : ''} />
              </button>
            </div>
            {backendOnline && (
              <div
                className="sidebar-status-row"
                title={
                  configured
                    ? '桌面 RPC 已配置'
                    : '对话与团队协作使用独立 agy CLI；接力支持文件派单协作'
                }
              >
                <i
                  className="neko-dot"
                  style={{
                    color:
                      bridge?.lastRpc?.success
                        ? 'var(--ok)'
                        : 'var(--gold)'
                  }}
                />
                <span>
                  {!configured
                    ? catalog.agents?.neko
                      ? '已检测到 agy 客户端'
                      : '猫猫文件协作模式'
                    : !bridge?.lastRpc
                      ? '已配置 RPC · 尚未派单'
                      : bridge.lastRpc.success
                        ? '猫猫上次派单已接收'
                        : '猫猫上次派单失败'}
                </span>
              </div>
            )}
          </div>
        </aside>

        {/* 右侧主工作区 */}
        <div className="orca-main" style={{ zIndex: 2 }}>
          {selected && (
            <header className="orca-header">
              <div className="header-left">
                <button
                  className="icon-tiny"
                  aria-label="切换侧栏"
                  title="切换侧栏 Ctrl+B"
                  onClick={() => collapse(!collapsed)}
                >
                  <PanelLeft size={16} />
                </button>
                {collapsed && <><button className="icon-tiny" aria-label="新建任务" onClick={newTask}><Plus size={16}/></button>{advancedTask()}</>}
                <strong className="header-task-title" title={selected.title}>
                  {selected.title}
                </strong>
                {activeChip && (
                  <span className={`neko-chip ${activeChip.cls}`}>
                    {activeChip.pulse && <i className="neko-dot neko-pulse" />}
                    {activeChip.text}
                  </span>
                )}
                {activeTask?.team && <Roster task={activeTask} />}
              </div>

              {(activeTask || activeText) && (
                <div className="header-controls">
                  {activeTask?.legacyArchive&&<button className="btn-orca" title="原历史只读，新草稿不会自动执行"
                    onClick={()=>{setPluginDraft(activeTask.command);setModalOpen(true)}}>从原需求新建</button>}
                  {activeTask && !activeTask.legacyArchive && !activeTask.team && activeTask.stage !== 'APPROVED' && (
                    <>
                      {/* 猫娘立绘胶囊选择 */}
                      <label className="neko-select-chip" title="切换第一棒猫娘">
                        <ChibiAvatar
                          character="neko"
                          nekoVariant={activeTask.nekoModel || 'carbon'}
                          interactive={false}
                          size={18}
                        />
                        <select
                          className="companion-picker"
                          aria-label="第一棒猫猫"
                          disabled={locked || !catalog.nekoModels.length}
                          value={activeTask.nekoModel || 'carbon'}
                          onChange={async (e) => {
                            const updated = await relayApi.patchTask(backendOnline, activeTask.id, {
                              nekoModel: e.target.value as NekoModelId
                            });
                            upsertTask(updated);
                          }}
                        >
                          {!catalog.nekoModels.some(m => m.id === (activeTask.nekoModel || 'carbon')) && (
                            <option value={activeTask.nekoModel || 'carbon'}>{NEKO_SHORT[activeTask.nekoModel || 'carbon']}猫</option>
                          )}
                          {catalog.nekoModels.map((m) => (
                            <option key={m.id} value={m.id} data-portrait={m.id} data-detail={m.fullName}>
                              {m.label.split(' · ')[0]}
                            </option>
                          ))}
                        </select>
                      </label>

                      {/* GPT 模型与思考强度合并胶囊 */}
                      <ModelPicker
                        catalog={catalog}
                        rows={catalog.gptModels}
                        model={activeTask.gptModel || DEFAULT_GPT_MODEL}
                        effort={activeTask.gptReasoningEffort || 'high'}
                        disabled={locked}
                        label="任务 GPT 模型"
                        onModel={() => {}}
                        onPickGpt={async (nextId, nextEffort) => {
                          const updated = await relayApi.patchTask(backendOnline, activeTask.id, {
                            gptModel: nextId,
                            gptReasoningEffort: nextEffort
                          });
                          upsertTask(updated);
                        }}
                        onEffort={async (nextEffort) => {
                          const updated = await relayApi.patchTask(backendOnline, activeTask.id, {
                            gptReasoningEffort: nextEffort
                          });
                          upsertTask(updated);
                        }}
                      />

                      {/* 自动/卡点胶囊 */}
                      <button
                        disabled={locked}
                        type="button"
                        className={`neko-chip ${activeTask.handoffMode === 'gate' ? 'c-gold' : 'c-mute'}`}
                        style={{ height: 28, padding: '0 11px', fontSize: 12, cursor: locked ? 'not-allowed' : 'pointer' }}
                        onClick={async () => {
                          const updated = await relayApi.patchTask(backendOnline, activeTask.id, {
                            handoffMode: activeTask.handoffMode === 'auto' ? 'gate' : 'auto'
                          });
                          upsertTask(updated);
                        }}
                      >
                        {activeTask.handoffMode === 'auto' ? '⚡ 自动交接' : '👀 卡点模式'}
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className={`btn-orca ${splitOpen ? 'btn-orca-teal' : 'btn-orca-ghost'}`}
                    data-core-split={activeText ? 'true' : undefined}
                    aria-pressed={splitOpen}
                    onClick={() => {
                      if (!splitOpen && leftTab === rightTab) setRightTab(leftTab === 'diff' ? 'chat' : 'diff');
                      setSplitOpen(!splitOpen);
                    }}
                    title="开启/关闭左右双栏分屏"
                  >
                    <Columns2 size={13} /> 分屏
                  </button>
                </div>
              )}
            </header>
          )}
          {activeText ? (
            <ErrorBoundary><React.Suspense fallback={<p role="status">正在加载任务…</p>}>
              <CoreDesk key={activeText.id} id={activeText.id} online={backendOnline} stream={stream} updatedAt={activeText.updatedAt}
                onSync={syncTextTask} render={workspace} onPreview={()=>splitOpen?setRightTab('preview'):setLeftTab('preview')} />
            </React.Suspense></ErrorBoundary>
          ) : activeTask ? workspace() : (
            <SceneContext.Provider value={sceneFor(scenes.choice)}>
            <NekoEmpty scene="welcome"
              title="今天想和 Neko 一起做什么？"
              description="在接入中心验证成员，新建任务时可查看当前可用的助手。"
            >
              <button
                type="button"
                className="btn-orca btn-neko"
                onClick={newTask}
              >
                <Plus size={13} /> 新建任务
              </button>
            </NekoEmpty>
            </SceneContext.Provider>
          )}
        </div>

        {modalOpen !== undefined && (
          <ErrorBoundary dismiss={()=>setModalOpen(undefined)}><React.Suspense fallback={<p role="status">正在加载新建任务…</p>}>
            <NewCommandModal
              open={modalOpen} pluginDraft={pluginDraft} firstMember={starter?.id} firstPage={starter?.page}
              initialWorkspace={selected?.workspacePath} worker={worker}
              backendOnline={backendOnline}
              catalog={catalog}
              onClose={() => {setModalOpen(false);setPluginDraft('');setStarter(undefined)}}
              onTextCreated={(created) => {
                ++historyVersion.current;
                knownTextTasks.current.add(created.id);
                setLeftTab('relay');
                setRightTab('diff');
                setTextTasks(prev => [created, ...prev.filter(t => t.id !== created.id)]);
                revealTask();
                setSelectedId(created.id);
              }}
              onCreate={async (input) => {
                const created = await relayApi.createTask(backendOnline, input);
                revealTask();
                upsertTask(created);
                if (input.topology !== 'relay') {
                  setSplitOpen(true);
                  setLeftTab('relay');
                  setRightTab(input.team ? 'chat' : 'terminal');
                }
              }}
            />
          </React.Suspense></ErrorBoundary>
        )}
      </div>
    </div>
  );
};
