import {useEffect} from 'react';
import {ChevronDown,SlidersHorizontal} from 'lucide-react';
import { useTaskSetup } from './TextTaskFields';
import { taskSummary, type Summary } from '../services/core';
import { SpeakerAvatar } from './NekoIcons';
import { useDialog } from './interaction';
import { useCatModels } from '../services/useCatModels';
import { agentGroups, DEFAULT_GPT_MODEL } from '../services/models';
import { useTeamForm } from './useTeamForm';
import { useLibrary } from './Library';
import { RichInput, flatten } from './RichInput';
import { ModelPicker } from './ModelPicker';
import React, { useState } from 'react';
import { Users, FolderOpen, X } from 'lucide-react';
import {
  HandoffMode,
  ModelCatalog,
  NekoModelId,
  ReasoningEffort,
  WorkflowTopology
} from '../types/relay';
import { relayApi } from '../services/api';
import { family, fit, friendlyModelName } from '../services/models';

const taskTypes = [
  ['smart', '智能编排', '推荐 · 自动规划分工'],
  ['project', '固定模板', '赛马、接力或审查'],
  ['single', '一人直接完成', '一人完成文本'],
  ['dual', '撰写与审查', '一人撰写，一人审查'],
  ['smartText','智能多成员','按需求安排团队']
] as const;
type TaskType = typeof taskTypes[number][0];

interface NewCommandModalProps {
  open: boolean;
  pluginDraft?:string;
  channelId?:string;
  channelAgents?:string[];
  channelRevision?:number;
  channelRoster?:string;
  related?:string[];
  candidate?:string;
  channelLabels?:Record<string,string>;
  firstMember?:string;
  firstPage?:boolean;
  initialWorkspace?: string;
  worker?:boolean;
  backendOnline: boolean;
  catalog: ModelCatalog;
  onClose: () => void;
  onTextCreated: (task: Summary) => void;
  onCreate: (input: {
    title: string;
    command: string;
    workspacePath: string;
    libraryIds?: string[];
    images?: string[];
    topology: WorkflowTopology;
    team?: import('../types/relay').TeamOptions;
    proxyPort?: number;
    handoffMode: HandoffMode;
    needsFrontend: boolean;
    gptTarget: 'desktop' | 'web' | 'codex';
    nekoModel: NekoModelId;
    gptModel: string;
    gptReasoningEffort: ReasoningEffort;
    fanoutModels?: Array<{
      agentType: 'neko' | 'gpt';
      model: string;
      reasoningEffort?: ReasoningEffort;
    }>;
  }) => Promise<void>;
}

// Keep examples separate from an unfinished task. Neither its files, prior
// grant nor its draft text should be carried into the onboarding example.
export const NewCommandModal: React.FC<NewCommandModalProps> = props => <>
  <TaskDialog {...props} open={props.open&&!props.firstMember} firstMember={undefined} firstPage={false}/>
  {props.firstMember&&<TaskDialog {...props} initialWorkspace={undefined}/>}
</>;

const TaskDialog: React.FC<NewCommandModalProps> = ({
  open,pluginDraft,firstMember,firstPage,channelId,channelAgents,channelRevision,channelRoster,related,candidate,channelLabels,
  initialWorkspace,worker:remoteWorker=false,
  backendOnline,
  catalog,
  onClose,
  onTextCreated,
  onCreate
}) => {
  const [taskType, setTaskType] = useState<TaskType>(firstPage?'project':channelId&&initialWorkspace?'smart':firstMember||channelId?'single':'smart');
  const [custom,expand]=useState(!!firstMember&&!firstPage);
  const [compatibility, setCompatibility] = useState(false);
  const smart = taskType === 'smart' && !compatibility;
  const project = taskType === 'project'||compatibility;
  const code = smart || project;
  const unified = !code || !compatibility;
  function selectType(value:TaskType){
    if(value!==taskType && (images.length||lib.ids.length||smartFiles.length)) return setError('请先移除当前任务的文件、图片和资料引用。');
    setCompatibility(false);
    setTaskType(value);
    expand(value!=='smart');
    setError('');
  }
  const [title, setTitle] = useState(firstPage?'我的第一张待办清单':'');
  const [images, setImages] = useState<string[]>([]);
  const [command, setCommand] = useState(firstPage?
    '请制作一个可离线打开的中文待办清单网页，交付 neko-todo.html。预置三条未完成的示例事项，勾选或取消时实时更新完成数，支持键盘操作和手机窄屏。把样式和脚本放在同一个 HTML 文件里，不加载外部资源。':
    firstMember?'请为「在任务列表显示完成进度」写三条可验证的验收标准，覆盖正常进度、空列表和全部完成。':'');
  const [attach,setAttach]=useState<number[]>([]);
  const references=[...(candidate?[candidate]:[]),...(related??[])];
  const chosen=references.filter((_,i)=>attach.includes(i));
  const taskCommand=command.trim()+chosen.map((part,i)=>'\n\n【参考资料 '+(i+1)+' · 仅供参考】\n'+part.split('\n').map(line=>'│ '+line).join('\n')).join('');
  const [textDir,setTextDir]=useState('');
  const [projectDir, setProjectDir] = useState(() => {
    if(firstMember||channelId)return '';
    try {
      return localStorage.getItem('neko:lastProject') || '';
    } catch {
      return '';
    }
  });

  const workspacePath=code?projectDir:textDir;
  const setWorkspacePath=code?setProjectDir:setTextDir;
  const [grantDir, setGrantDir] = useState('');
  const [mode, setMode] = useState<'auto' | 'direct' | 'harness' | 'switch'>('auto');
  const setup = useTaskSetup(open && backendOnline && unified, taskType, workspacePath.trim(),taskCommand,firstMember,images[0],firstPage,remoteWorker,channelId,channelAgents,channelRevision,channelLabels);
  const lib = useLibrary(workspacePath);
  const wasOpen=React.useRef(false);
  useEffect(()=>{
    if(open&&!wasOpen.current&&initialWorkspace&&!title&&!command&&!images.length&&!lib.ids.length){
      if(!/[/\\]text-spaces[/\\]/.test(initialWorkspace))setProjectDir(initialWorkspace);
    }
    if(open&&!wasOpen.current&&pluginDraft)setCommand(old=>old?old+'\n\n'+pluginDraft:pluginDraft);
    wasOpen.current=open;
  },[open,pluginDraft,initialWorkspace,title,command,images.length,lib.ids.length]);
  const [topology, setTopology] = useState<WorkflowTopology>('relay');
  const [handoffMode, setHandoffMode] = useState<HandoffMode>('auto');
  const [needsFrontend, setNeedsFrontend] = useState(true);
  const [nekoModel, setNekoModel] = useState<NekoModelId>('carbon');
  const [gptModel, setGptModel] = useState<string>(DEFAULT_GPT_MODEL);
  const [gptReasoningEffort, setGptReasoningEffort] = useState<ReasoningEffort>('high');
  const [fishReasoningEffort, setFishReasoningEffort] = useState<ReasoningEffort>('high');
  const [fanoutGptB, setFanoutGptB] = useState<string>('gpt-6.2-sol');
  const [fanoutEffortB, setFanoutEffortB] = useState<ReasoningEffort>('medium');
  const [submitting, setSubmitting] = useState(false);

  const [team, setTeam] = useState(false);
  const [files, setFiles] = useState('');
  const [smartFiles,pickFiles]=useState<string[]>([]);
  useEffect(()=>{pickFiles([])},[workspacePath,open]);
  const [meeting, setMeeting] = useState(true);
  const [solo, setSolo] = useState(false);
  const { planner, reviewer, worker, pool, setPlanner, setReviewer, setWorker, selectPool } =
    useTeamForm(catalog, solo);
  const [proxy, setProxy] = useState(false),
    [port, setPort] = useState('7890');
  const cats = useCatModels(!!(open && !unified && team && catalog.agents?.neko), proxy ? Number(port) : 0);
  const count = solo ? 1 : pool.length;
  const needsDiscussion = !solo && pool.some((m) => ![planner, worker, reviewer].includes(m));
  const [retroMode, setRetroMode] = useState('auto');
  const [useRules, enableRules] = useState(false);
  const [personal, setPersonal] = useState(false);
  const [blindReview, enableBlind] = useState(true);
  const [cap, setCap] = useState('');
  const [reuse, setReuse] = useState(false);
  const [fix, setFix] = useState(false);

  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [auto, setAuto] = useState(false);
  const [level, difficulty] = useState('auto');
  const baseCalls = 3 + ((meeting || needsDiscussion || auto) && count > 1 ? count : 0) + (fix ? 2 : 0);
  const [routing, route] = useState('');
  const [allocating, allocate] = useState(false);
  const choices = React.useMemo(() => agentGroups(catalog, cats || []), [catalog, cats]);
  const { ref, fromBackdrop } = useDialog(open, onClose, submitting || allocating || lib.busy);
  const sending = React.useRef(false);
  React.useEffect(() => {
    if (!catalog.gptModels.length) return;
    if (!catalog.gptModels.some((m) => m.id === gptModel)) setGptModel(catalog.gptModels[0].id);
    if (!catalog.gptModels.some((m) => m.id === fanoutGptB))
      setFanoutGptB((catalog.gptModels[1] || catalog.gptModels[0]).id);
  }, [catalog, gptModel, fanoutGptB]);
  const selected = (i: number) => choices[i].rows.find((x) => pool.includes(x.id))?.id;
  function adjust(next: string[]) {
    if (next.length === 0) {
      setError('请至少保留一位成员');
      return;
    }
    setError('');
    route('');
    selectPool(next);
  }
  const options = pool.map((id) => (
    <option key={id} value={id}>
      {friendlyModelName(id, id.startsWith('gpt-') ? gptReasoningEffort : undefined)}
    </option>
  ));
  async function distribute() {
    setError('');
    allocate(true);
    route('');
    try {
      const answer = await relayApi.assign({
        pool,
        command,
        files: files.split(/[，,\n]/).filter((x) => x.trim()),
        difficulty: level,
        proxyPort: proxy ? Number(port) : 0
      });
      setPlanner(answer.planner);
      setWorker(answer.worker);
      setReviewer(answer.reviewer);
      route(answer.note);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      allocate(false);
    }
  }
  const check = async () => {
    setStatus('');
    const selected = solo ? [worker] : pool;
    if (
      team &&
      (solo || !auto) &&
      selected.some((x) => x === 'neko' || x.startsWith('neko:')) &&
      !catalog.agents?.neko
    )
      throw Error('未检测到猫猫 agy，请刷新本机 Agent。');
    const info = await relayApi.checkBridge(proxy ? Number(port) : 0);
    setStatus(
      (info.dsh ? '大肥鱼可用 · 已检测客户端或百炼配置' : '未找到 DSH') +
        (proxy ? ' · 端口可连接，未验证外网' : ' · 继承现有网络')
    );
    if (
      team &&
      (solo || !auto) &&
      (worker === 'dsh' || (!solo && [planner, reviewer].includes('dsh'))) &&
      !info.dsh
    )
      throw Error('未检测到 DSH 或百炼配置。');
  };
  if (!open) return null;

  async function createProject() {
    if (team || proxy) {
      if (!backendOnline) throw Error('请先连接本地后端。');
      await check();
    }
    const effectiveGptModel = team
      ? solo
        ? family(worker) === 'GPT'
          ? worker
          : gptModel
        : selected(0) || gptModel
      : gptModel;
    const effectiveEffort = fit(catalog, effectiveGptModel, gptReasoningEffort);
    const effectiveEffortB = fit(catalog, fanoutGptB, fanoutEffortB);

    const fanoutModels =
      topology === 'fanout' || topology === 'hybrid'
        ? [
            {
              agentType: 'gpt' as const,
              model: effectiveGptModel,
              reasoningEffort: effectiveEffort
            },
            {
              agentType: 'gpt' as const,
              model: fanoutGptB,
              reasoningEffort: effectiveEffortB
            }
          ]
        : undefined;

    await onCreate({
      title: title.trim(),
      command: command.trim(),
      images,
      libraryIds: lib.ids,
      workspacePath: workspacePath.trim(),
      topology: team ? 'fanout' : topology,
      proxyPort: proxy ? Number(port) : 0,
      team: team
        ? {
            solo,
            members: solo ? undefined : pool,
            auto: !solo && auto,
            difficulty: solo ? 'auto' : level,
            meeting: !solo && count > 1 && (meeting || needsDiscussion || auto),
            planner: solo ? worker : planner,
            reviewer: solo ? worker : reviewer,
            reuse,
            retroMode,
            useRules,
            fishMode: proxy ? 'harness' : mode,
            fishReasoningEffort,
            directBailian: mode === 'direct' && !proxy,
            blindReview,
            personal,
            cap: cap ? Number(cap) : undefined,
            files: files
              .split(/[，,\n]/)
              .map((x) => x.trim())
              .filter(Boolean),
            worker,
            maxFixes: fix ? 1 : 0
          }
        : undefined,
      handoffMode,
      needsFrontend,
      gptTarget: 'codex',
      nekoModel,
      gptModel: effectiveGptModel,
      gptReasoningEffort: effectiveEffort,
      fanoutModels
    });
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if ((!unified && !title.trim()) || !command.trim() || ((code||remoteWorker) && !workspacePath.trim())) {
      setError(unified ? '请填写工作区和需求' : '请填写任务名称、工作区和需求');
      return;
    }
    if (unified && taskCommand.length>16384) {
      setError('需求和参考资料合计超过 16384 字符，请精简需求或取消勾选。');
      return;
    }
    if (lib.busy || sending.current || allocating || (unified && !setup.ready)) return;
    if (
      !unified &&
      team &&
      !solo &&
      (![worker, planner, reviewer].every((id) => pool.includes(id)) ||
        pool.some((id) => !choices.some((g) => g.available && g.rows.some((row) => row.id === id))))
    ) {
      setError('有成员不可用，请更新团队选择后重试');
      return;
    }
    if (!backendOnline && (images.length || lib.ids.length)) {
      setError('图片任务需要连接本地后端');
      return;
    }
    sending.current = true;
    setSubmitting(true);
    setError('');
    try {
      if (unified) {
        const task = await setup.create(title.trim(), workspacePath.trim(), taskCommand,
          smart ? {images,libraryIds:lib.ids,files:smartFiles} : undefined);
        onTextCreated(taskSummary(task));
      } else {
        await createProject();
      }
      try {
        if(code)localStorage.setItem('neko:lastProject', workspacePath.trim());
      } catch {}
      setTitle('');
      setCompatibility(false);
      setTaskType('smart');expand(false);
      setCommand('');
      setImages([]);
      lib.sent();
      setMode('auto');
      setGrantDir('');
      setFiles('');
      setReuse(false);
      setFix(false);
      setStatus('');
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      className="orca-modal-backdrop"
      onPointerDown={(e) => {
        fromBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (
          fromBackdrop.current &&
          e.target === e.currentTarget &&
          !submitting &&
          !lib.busy &&
          !allocating
        )
          onClose();
      }}
    >
      <div ref={ref} className="orca-modal" role="dialog" aria-modal="true" aria-label="新建任务">
        <div className="orca-modal-head">
          <strong><img src="/sprites/star-gem.webp" alt="" />新建任务</strong>
          <button
            type="button"
            className="icon-tiny"
            disabled={submitting || allocating || lib.busy}
            onClick={onClose} aria-label="关闭"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="orca-modal-form ns-composer"
          onInvalidCapture={()=>expand(true)}
          aria-busy={submitting}
          ref={(node) => {
            if (node) node.inert = submitting;
          }}
        >
          {channelId&&<small className="n-roster">本会话 · {channelRoster}。{code||taskType==='smartText'?'智能编排和工程执行以计划中的成员和档位为准。':'单人和双人文本任务沿用本群档位。'}{channelAgents?.some(id=>id.startsWith("neko:claude-"))&&"小克在 Antigravity 中支持单人文本和双人审查。"}</small>}
          <div className="task-types ns-delivery" role="group" aria-label="交付类型">
            <button type="button" aria-pressed={code} disabled={allocating||lib.busy} onClick={()=>!code&&selectType('smart')}>
              <strong>工程开发</strong><small>读写项目代码，预览与验收</small></button>
            <button type="button" aria-pressed={!code} disabled={allocating||lib.busy} onClick={()=>code&&selectType('single')}>
              <strong>文本与方案</strong><small>只交付分析或文案</small></button>
          </div>
          <div className="core-goals" role="group" aria-label="编排方式">
            {taskTypes.filter(([value])=>code===(value==='smart'||value==='project')).map(([value,label,hint])=>
              <button type="button" key={value} title={hint} aria-pressed={unified&&value===taskType} disabled={allocating||lib.busy}
                onClick={()=>selectType(value)}>{label}{value==='smart'?' · 推荐':''}</button>)}
          </div>
          <div className="ns-location">
            <label className="orca-field">
              <span>{remoteWorker?'工作机上的项目目录':project || smart ? '本地工作区目录' : '项目目录（可选，留空使用独立文本空间）'}</span>
              <div className="mini-row">
                <input
                  type="text"
                  className="orca-input mono flex-1"
                  aria-label={remoteWorker?'工作机上的项目目录':project || smart ? '本地工作区目录' : '项目目录'}
                  placeholder={remoteWorker?'/home/me/project':firstPage&&project?'选择空文件夹，或粘贴完整路径':undefined}
                  value={workspacePath}
                  onChange={(e) => {
                    setWorkspacePath(e.target.value);
                    setFiles('');
                  }}
                  required={code||remoteWorker}
                />
                {!remoteWorker&&<button
                  type="button"
                  className="btn-orca"
                  onClick={async () => {
                    const picked = await relayApi.pickLocalDirectory(backendOnline).catch((e) => {
                      setError(String(e));
                      return null;
                    });
                    if (picked && picked !== workspacePath) {
                      setWorkspacePath(picked);
                      setFiles('');
                    }
                  }}
                  title="打开本机文件夹选择对话框"
                >
                  <FolderOpen size={14} /> 浏览
                </button>}
              </div>
              {remoteWorker&&<small>填写工作机上的绝对路径。任务在工作机执行，断开连接后可重新打开原任务。</small>}
            </label>
          </div>


          {!!references.length&&<div className="ns-transfer">
            <strong>参考资料 · 已选 {chosen.length} / {references.length}</strong>
            <small> 只发送勾选的内容。请在需求中说明希望工友怎么处理。</small>
            {references.map((part,i)=><div key={i}>
              <label><input type="checkbox" checked={attach.includes(i)} onChange={e=>setAttach(e.target.checked?[...attach,i]:attach.filter(n=>n!==i))}/>
               {candidate&&i===0?'附带工友原稿':part.startsWith('核对意见 · ')?'附带独立核对意见':'附带引用或话题内容'} · {Array.from(part).length} 字符</label>
              <details><summary>查看{candidate&&i===0?'原稿':'引用'} · {part.slice(0,40)}{part.length>40?'…':''}</summary><p>{part}</p></details>
            </div>)}
            <details className="ns-transfer-preview"><summary>预览提交的需求和参考资料 · {taskCommand.length} / 16384</summary><p>{taskCommand}</p></details>
          </div>}
          <div className="orca-field ns-command">
            <span>任务需求</span>
            {smart ? <RichInput directImages lib={lib} workspace={workspacePath} images={images} setImages={setImages}
                text={command} edit={setCommand} files={smartFiles} removeFile={p=>pickFiles(smartFiles.filter(f=>f!==p))}
                addFile={p=>{if(smartFiles.length>=32){setError('最多引用 32 个文件');return false}
                  pickFiles([...new Set([...smartFiles,p])]);return true}}
                aria-label="任务需求" rows={4} maxLength={16384} className="orca-input" required
                placeholder="描述目标和验收条件 · @文件 · Ctrl+V 贴图"/> : unified ? (
              <textarea aria-label="任务需求" onKeyDown={e=>{if(setup.direct && e.key==='Enter' && !e.shiftKey && !e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.form?.requestSubmit()}}} className="orca-input" rows={4} required maxLength={16384}
                value={command} onChange={e => setCommand(e.target.value)}
                placeholder={smart ? '告诉 Neko 你想完成什么、有哪些限制，以及怎样算完成。' : project ? '描述开发目标、接口和验收标准' : '写下目标、输出格式和验收标准。仅发送文字，不读取项目文件。'}/>
            ) : (
              <RichInput
                lib={lib}
                workspace={workspacePath}
                images={images}
                setImages={setImages}
                text={command}
                edit={setCommand}
                addFile={(p) => {
                  const next = [
                    ...new Set([
                      ...files
                        .split(/[，,\n]/)
                        .map((x) => x.trim())
                        .filter(Boolean),
                      p
                    ])
                  ];
                  if (next.length > 100 || /[，,]/.test(p)) {
                    setError('最多 100 个文件，文件名不能包含逗号');
                    return false;
                  }
                  setError('');
                  setFiles(next.join('\n'));
                  return true;
                }}
                rows={3}
                className="orca-input"
                placeholder="输入目标 · @引用文件 · Ctrl+V 贴图"
                required
              />
            )}
          </div>

          {unified&&setup.quick}
          <div className="ns-options">
            <button className="ns-custom" type="button" aria-expanded={custom} aria-controls="ns-custom-body" aria-label="自定义设置"
              onClick={()=>expand(!custom)}>
              <span className="ns-method"><SlidersHorizontal size={15}/>{code?'工程开发':'文本与方案'} · {taskTypes.find(row=>row[0]===taskType)?.[1]}</span>
              {unified?setup.summary:<span className="ns-summary">兼容模式</span>}
              <span>自定义设置 <ChevronDown size={15}/></span>
            </button>
            <div id="ns-custom-body" hidden={!custom} className="ns-custom-body">
            <label className="orca-field">
              <span>任务名称{unified&&'（可选）'}</span>
              <input
                type="text"
                className="orca-input"
                placeholder={unified ? '留空时使用需求首行' : '例如：猫咪每日幸运签'}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required={!unified}
              />
            </label>
          <div className="orca-field">
            {!unified && (
              <div className="topo-grid">
                <button
                  type="button"
                  aria-pressed={!team && topology === 'relay'}
                  className={`topo-card ${!team && topology === 'relay' ? 'is-on' : ''}`}
                  onClick={() => {
                    setTeam(false);
                    setTopology('relay');
                    setError('');
                  }}
                >
                  <strong>↕ 纵向接力</strong>
                  <small>猫猫前端 → GPT 后端</small>
                </button>
                <button
                  type="button"
                  aria-pressed={!team && topology === 'fanout'}
                  className={`topo-card ${!team && topology === 'fanout' ? 'is-on' : ''}`}
                  onClick={() => {
                    setTeam(false);
                    setTopology('fanout');
                    setError('');
                  }}
                >
                  <strong>⇄ 横向赛马</strong>
                  <small>独立工作区并行开发</small>
                </button>
                <button
                  type="button"
                  aria-pressed={!team && topology === 'hybrid'}
                  className={`topo-card ${!team && topology === 'hybrid' ? 'is-on' : ''}`}
                  onClick={() => {
                    setTeam(false);
                    setTopology('hybrid');
                    setError('');
                  }}
                >
                  <strong>☍ 纵横合体</strong>
                  <small>先定接口，再并行开发</small>
                </button>
                <button
                  type="button"
                  aria-pressed={team}
                  className={'topo-card ' + (team ? 'is-on' : '')}
                  onClick={() => {
                    if (!team && !solo) {
                      const original = selected(0);
                      if (original && original !== gptModel) {
                        selectPool(pool.map((m) => (m === original ? gptModel : m)));
                        if (planner === original) setPlanner(gptModel);
                        if (reviewer === original) setReviewer(gptModel);
                        if (worker === original) setWorker(gptModel);
                      }
                    }
                    setTeam(true);
                    setError('');
                  }}
                >
                  <strong>
                    <Users size={14} /> 协作开发
                  </strong>
                  <small>自选成员与分工</small>
                </button>
              </div>
            )}
          </div>
          {unified ? setup.fields : <>
          {team && (
            <div className="team-box">
              <div className="mini-row">
                {[true, false].map((one) => (
                  <button
                    type="button"
                    key={String(one)}
                    className={'btn-orca ' + (solo === one ? 'btn-orca-active' : '')}
                    aria-pressed={solo === one}
                    onClick={() => {
                      setSolo(one);
                      if (one) setAuto(false);
                      if (!one) adjust(pool);
                    }}
                  >
                    {one ? '单 AI 全程' : '团队协作'}
                  </button>
                ))}
              </div>
              {!solo && (
                <>
                  <div className="roster-list">
                    <div className="mini-row">
                      <strong>
                        本次成员 · {count} / {choices.length}
                      </strong>
                      <button
                        type="button"
                        className="btn-orca ml-auto"
                        onClick={() =>
                          adjust(
                            choices.flatMap((g, i) =>
                              !g.available || !g.rows.length
                                ? []
                                : [
                                    selected(i) ||
                                      (g.rows.find((r) => /-high$/i.test(r.id)) || g.rows[0]).id
                                  ]
                            )
                          )
                        }
                      >
                        全选可用
                      </button>
                    </div>
                    {choices.map((g, i) => {
                      const id = selected(i),
                        disabled = !g.available || !g.rows.length;
                      return (
                        <div key={g.title} className={'member-row ' + (id ? 'joined' : '')}>
                          <label>
                            <input
                              type="checkbox"
                              checked={!!id}
                              disabled={(!id && !!disabled) || allocating}
                              onChange={() => {
                                const preferred = g.rows.find((r) => /-high$/i.test(r.id)) || g.rows[0];
                                adjust(id ? pool.filter((m) => m !== id) : [...pool, preferred.id]);
                              }}
                            />{' '}
                            <SpeakerAvatar speaker={id || g.rows[0]?.id || g.code} size={22} interactive={false}/>
                            {g.title}
                          </label>
                          {disabled ? (
                            <small>
                              {g.code === 'kimi'
                                ? '未配置 Moonshot API'
                                : g.code === 'claude'
                                  ? '等待 Claude 模型列表'
                                  : '未检测到'}
                            </small>
                          ) : g.rows.length === 1 && !['gpt', 'neko', 'claude', 'dsh'].includes(g.code) ? (
                            <span className="member-static-badge">{g.rows[0].label}</span>
                          ) : (
                            <ModelPicker
                              catalog={catalog}
                              rows={g.rows}
                              model={id || g.rows[0].id}
                              effort={g.code === 'gpt' ? gptReasoningEffort : undefined}
                              onEffort={g.code === 'gpt' ? setGptReasoningEffort : undefined}
                              fishEffort={g.code === 'dsh' ? fishReasoningEffort : undefined}
                              onFishEffort={g.code === 'dsh' ? setFishReasoningEffort : undefined}
                              disabled={!id || allocating}
                              label={g.title + ' 模型'}
                              onModel={(value) => {
                                adjust(pool.map((m) => (m === id ? value : m)));
                                if (g.code === 'gpt') {
                                  setGptModel(value);
                                  setGptReasoningEffort((prev) => fit(catalog, value, prev));
                                }
                                if (planner === id) setPlanner(value);
                                if (worker === id) setWorker(value);
                                if (reviewer === id) setReviewer(value);
                              }}
                            />
                          )}
                        </div>
                      );
                    })}
                    <small>
                      小克使用猫猫账号的 Claude 模型。其余入选成员参与方案讨论。复杂任务必须由 GPT 或
                      Antigravity 审查。
                    </small>
                  </div>
                  <div className="mini-row">
                    <select
                      aria-label="任务难度"
                      className="slim-select"
                      value={level}
                      onChange={(e) => {
                        difficulty(e.target.value);
                        route('');
                      }}
                    >
                      <option value="auto">自动判断难度</option>
                      <option value="easy">简单</option>
                      <option value="normal">常规</option>
                      <option value="hard">复杂</option>
                    </select>
                    <button
                      type="button"
                      className="btn-orca"
                      disabled={allocating || !command.trim() || !backendOnline}
                      onClick={distribute}
                    >
                      {allocating ? '读取额度中…' : '按额度与难度分配并预览'}
                    </button>
                  </div>
                  <label className="mini-row">
                    <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
                    启动时按剩余额度和难度自动分工
                  </label>
                  <small>
                    仅从上方已选成员分配，可能减少参与人数。未知或用尽的成员跳过，低于 15% 或 5
                    元时降低优先级。综合同难度同角色的验收、返工和实测 Token。{routing}
                  </small>
                </>
              )}
              {solo ? (
                <small>同一模型负责拆解、实现与自查，缺少独立复审。</small>
              ) : (
                <div className="grid-2">
                  {['负责人', '审查人'].map((name, i) => (
                    <label className="orca-field" key={name}>
                      <span>{name}</span>
                      <select
                        className="slim-select"
                        value={i ? reviewer : planner}
                        onChange={(e) => (i ? setReviewer : setPlanner)(e.target.value)}
                      >
                        {options}
                      </select>
                    </label>
                  ))}
                </div>
              )}
              <label className="orca-field">
                <span>允许交付的相对路径 · 最多 100 个，原文件合计 160 KB</span>
                <textarea
                  rows={2}
                  required
                  className="orca-input mono"
                  value={files}
                  onChange={(e) => setFiles(e.target.value)}
                  placeholder="src/format.mjs, tests/format.test.mjs"
                />
              </label>
              <input
                className="orca-input mono"
                placeholder="可选 · 相对目录，如 src/components"
                value={grantDir}
                onChange={(e) => setGrantDir(e.target.value)}
              />
              <button
                type="button"
                className="btn-orca"
                disabled={!grantDir.trim()}
                onClick={async () => {
                  try {
                    const dir = grantDir.trim().replaceAll('\\', '/').replace(/\/+$/, '');
                    if (!dir) return;
                    const tree = await relayApi.treeFor(workspacePath.trim());
                    const matches = flatten(tree.tree).filter((p) => p.startsWith(dir + '/'));
                    if (!matches.length) throw Error('目录中没有可选的文本文件');
                    const paths = [
                      ...new Set([
                        ...files
                          .split(/[，,\n]/)
                          .map((p) => p.trim())
                          .filter(Boolean),
                        ...matches
                      ])
                    ];
                    if (paths.length > 100 || paths.some((p) => /[，,\n]/.test(p)))
                      throw Error('请缩小目录范围，最多 100 项，路径不能包含逗号');
                    setFiles(paths.join('\n'));
                    setError('');
                  } catch (e) {
                    setError(String(e));
                  }
                }}
              >
                展开交付目录
              </button>
              {!proxy && (
                <label className="mini-row">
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
                  <small>两条通道共用百炼，券尽可能产生现金费用</small>
                </label>
              )}
              {!solo &&
                (count === 1 ? (
                  <small>三个角色选了同一个模型。选择不同模型即可互相讨论。</small>
                ) : (
                  <label className="mini-row">
                    <input
                      type="checkbox"
                      checked={meeting || needsDiscussion || auto}
                      disabled={needsDiscussion || auto}
                      onChange={(e) => setMeeting(e.target.checked)}
                    />
                    开工前自动讨论 · {count} 个模型互相回应，负责人敲定方案
                    {needsDiscussion ? '（含额外顾问，需讨论）' : auto ? '（自动分工需要讨论）' : ''}
                  </label>
                ))}
              <small>
                需求和所选源码将发给所选模型。
                {(meeting || needsDiscussion || auto) && count > 1
                  ? blindReview
                    ? '执行者读取讨论记录，终审时不附带团队意见。'
                    : '执行和终审都会读取讨论记录。'
                  : '按拆解、实现、审查顺序执行。'}
                正常约 {(meeting || needsDiscussion || auto) && count > 1 ? 3 + count : 3}{' '}
                次调用，不含返工。 请勿包含密钥或隐私。
              </small>
            </div>
          )}
          <div className="grid-2">
            {team && (
              <div className="orca-field">
                <span>{solo ? '全程模型与推理强度' : '执行者'}</span>
                {solo ? (
                  <ModelPicker
                    catalog={catalog}
                    model={worker}
                    onModel={(next) => {
                      setWorker(next);
                      if (family(next) === 'GPT') {
                        setGptModel(next);
                        setGptReasoningEffort((prev) => fit(catalog, next, prev));
                      }
                    }}
                    effort={gptReasoningEffort}
                    onEffort={setGptReasoningEffort}
                    fishEffort={fishReasoningEffort}
                    onFishEffort={setFishReasoningEffort}
                    port={proxy ? Number(port) : 0}
                    label="全程模型"
                  />
                ) : (
                  <select
                    className="slim-select"
                    aria-label="执行者"
                    value={worker}
                    onChange={(e) => setWorker(e.target.value)}
                  >
                    {options}
                  </select>
                )}
              </div>
            )}
            {!team && topology !== 'fanout' && (
              <div className="orca-field">
                <span>第一棒猫娘</span>
                <div className="mini-neko-row">
                  {!catalog.nekoModels.length && <small>暂无可选模型 · 默认使用碳猫</small>}
                  {catalog.nekoModels.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`mini-neko-btn ${nekoModel === m.id ? 'is-on' : ''}`}
                      onClick={() => setNekoModel(m.id)}
                    >
                      <img src={'/sprites/'+m.id+'-idle.webp'} alt={m.label} />
                      {m.label.split(' · ')[0]}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {!team && (
              <div className="orca-field">
                <span>{topology === 'relay' ? '第二棒 GPT 与思考强度' : '主力 GPT / 赛道 A'}</span>
                <ModelPicker
                  catalog={catalog}
                  rows={catalog.gptModels}
                  model={gptModel}
                  onModel={(next) => {
                    setGptModel(next);
                    setGptReasoningEffort((prev) => fit(catalog, next, prev));
                  }}
                  effort={gptReasoningEffort}
                  onEffort={setGptReasoningEffort}
                  label="主力 GPT"
                />
              </div>
            )}

            {!team && topology !== 'relay' && (
              <div className="orca-field">
                <span>赛马对手 / 赛道 B (独立 Worktree)</span>
                <ModelPicker
                  catalog={catalog}
                  rows={catalog.gptModels}
                  model={fanoutGptB}
                  onModel={(next) => {
                    setFanoutGptB(next);
                    setFanoutEffortB((prev) => fit(catalog, next, prev));
                  }}
                  effort={fanoutEffortB}
                  onEffort={setFanoutEffortB}
                  label="赛道 B"
                />
              </div>
            )}
          </div>

          {!team && topology !== 'fanout' && (
            <div className="mini-row">
              <button
                type="button"
                className={`btn-orca ${handoffMode === 'auto' ? 'btn-orca-teal' : ''}`}
                onClick={() => setHandoffMode(handoffMode === 'auto' ? 'gate' : 'auto')}
              >
                {handoffMode === 'auto' ? '⚡ 全自动交接' : '👀 阶段卡点确认'}
              </button>
              <button
                type="button"
                className={`btn-orca ${needsFrontend ? 'btn-orca-pink' : ''}`}
                onClick={() => setNeedsFrontend(!needsFrontend)}
              >
                {needsFrontend ? '含前端研发' : '免前端（纯契约）'}
              </button>
            </div>
          )}

          {team && (
            <label className="mini-row">
              <input type="checkbox" checked={reuse} onChange={(e) => setReuse(e.target.checked)} />
              将本项目固定记忆和最近 3 条已批准的协作评语发给本轮模型
            </label>
          )}
          {team && (
            <label className="mini-row">
              <input type="checkbox" checked={fix} onChange={(e) => setFix(e.target.checked)} />
              允许一次自动返工及复审，最多额外 2 次调用
            </label>
          )}
          {team && (
            <div className="team-box">
              <label className="mini-row">
                本轮调用上限（可选）
                <input
                  type="number"
                  className="slim-select"
                  min={auto && !solo ? 3 : baseCalls}
                  step={1}
                  placeholder="不限次数"
                  aria-label="手动调用上限"
                  value={cap}
                  onChange={(e) => setCap(e.target.value)}
                />
              </label>
              <small>
                开发预计 {baseCalls} 次，含讨论{' '}
                {(meeting || needsDiscussion || auto) && count > 1 ? count : 0} 次、返工 {fix ? 2 : 0}{' '}
                次。默认按流程结束，超过估算仍可恢复。手动上限包含失败请求和复盘。
              </small>
              <label className="mini-row">
                验收后复盘
                <select
                  className="slim-select"
                  value={retroMode}
                  onChange={(e) => setRetroMode(e.target.value)}
                >
                  <option value="auto">自动分级</option>
                  <option value="local">本地整理 · 0 次</option>
                  <option value="single">审查人总结 · 1 次</option>
                  <option value="team">全员复盘 · 最多 {count} 次</option>
                </select>
              </label>
              <small>
                {retroMode === 'auto'
                  ? '简单任务本地整理，常规任务由审查人总结。复杂任务、返工或退回后全员复盘。'
                  : retroMode === 'local'
                    ? '只摘录已有记录，不请求模型。'
                    : '发送本轮协作摘录，汇总后由你决定是否采纳。'}
                {retroMode !== 'local' && ' 模型复盘会消耗额度，可随时停止。'}
              </small>
              <label className="mini-row">
                <input
                  type="checkbox"
                  checked={blindReview}
                  onChange={(e) => enableBlind(e.target.checked)}
                />
                独立终审 · 隐藏前序讨论和方案结论
              </label>
              <strong>团队约定 · backend/AGENTS.md</strong>
              <small>开发和复盘共用，保留各客户端自己的设置。</small>
              <label className="mini-row">
                <input
                  type="checkbox"
                  checked={personal}
                  onChange={(e) => setPersonal(e.target.checked)}
                />
                补读个人规则 · 发送给各自模型
              </label>
              <small>
                仅在需要时开启。GPT 读取 .codex/AGENTS.md，猫猫读取
                .gemini/config/GEMINI.md。成员回复可能引用个人内容。
              </small>
              <label className="mini-row">
                <input
                  type="checkbox"
                  checked={useRules}
                  onChange={(e) => enableRules(e.target.checked)}
                />
                叠加项目根目录的 AGENTS.md 和成员偏好
              </label>
              {useRules && (
                <small>
                  项目规则发给全部成员。AGENTS.gpt.md、AGENTS.neko.md、AGENTS.claude.md、AGENTS.dsh.md、AGENTS.kimi.md、AGENTS.acp.md
                  分别追加给相应成员，随任务保存在本机。每份最多 4000 字。
                </small>
              )}
            </div>
          )}
          <div className="mini-row">
            <label className="mini-row">
              <input
                type="checkbox"
                checked={proxy}
                onChange={(e) => {
                  setProxy(e.target.checked);
                  setStatus('');
                }}
              />
              免 TUN · 本地 HTTP 代理
            </label>
            {proxy && (
              <input
                className="orca-input mono"
                style={{ width: 95 }}
                type="number"
                min="1"
                max="65535"
                required
                value={port}
                onChange={(e) => {
                  setPort(e.target.value);
                  setStatus('');
                }}
              />
            )}
            {(proxy || team) && (
              <button
                type="button"
                className="btn-orca ml-auto"
                onClick={() => {
                  setError('');
                  void check().catch((e) => setError(e.message));
                }}
              >
                检查环境
              </button>
            )}
          </div>
          {proxy && (
            <small>
              仅给本任务的 Codex、DSH 子进程传入 127.0.0.1 的 HTTP / Mixed 端口。需本地代理已启动。
            </small>
          )}
          {status && <small>{status}</small>}
          </>}
            </div>
          </div>
          {code&&!channelId&&!remoteWorker&&!setup.coreOnly&&<details className="ns-compat" open={!unified||undefined}>
            <summary>图片与资料库 · 兼容模式</summary>
            <button type="button" className="btn-orca" disabled={lib.busy||allocating} onClick={()=>{
              if(images.length||lib.ids.length||smartFiles.length)return setError('请先移除文件、图片和资料引用。');
              setCompatibility(unified);expand(true);setError('');
            }}>{unified?'切换至兼容模式':'返回统一开发'}</button>
          </details>}
          {unified&&!custom&&setup.alert&&<small role="status">{setup.alert}</small>}
          {unified&&setup.consent}
          {error && (
            <div role="alert" className="orca-alert">
              {error}
            </div>
          )}
          <div className="orca-modal-foot">
            {unified ? (
              <div className="launch-summary">{channelId&&!setup.noMember&&!smart&&!project&&<strong>最多 {setup.maxCalls} 次 · </strong>}{setup.noMember&&channelId?<span>当前会话没有可执行成员，请返回会话邀请工友或调整连接。</span>:setup.noMember?<><span>{setup.alert}</span><button type="button" className="btn-orca" onClick={()=>{onClose();window.dispatchEvent(new Event('neko:setup-members'))}}>保留草稿并接入</button></>:setup.direct?setup.recipient+' · Enter 直接执行 1 次，计入成员额度 · Shift+Enter 换行':taskType==='smartText'?'仅交付文本 · 规划计入调用预算':smart ? '规划计入预算 · 确认后执行 · '+setup.delivery : project ? '确认计划后读取指定文件 · 确认交付后写入' : setup.recipient+' · '+setup.confirmReason+' · Enter 换行，确认计划后才调用模型'}</div>
            ) : (
              <div className="launch-summary">
                <span className="avatar-stack">
                  {(team ? solo ? [worker] : pool : topology === 'fanout' ? [gptModel,fanoutGptB] :
                    topology === 'hybrid' ? [nekoModel,gptModel,fanoutGptB] : [nekoModel,gptModel]
                  ).map((m,i) => <SpeakerAvatar key={i} speaker={m} fallbackVariant={nekoModel} size={25} interactive={false}/>)}
                </span>
                {team ? solo ? '单 AI 全程' : count + ' 位成员 · ' + (auto ? '自动分工' : '指定分工')
                  : topology === 'fanout' ? '横向赛马' : topology === 'hybrid' ? '纵横合体' : '纵向接力'}
              </div>
            )}
            <button
              type="button"
              className="btn-orca"
              disabled={submitting || allocating || lib.busy}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn-orca btn-orca-primary"
              disabled={submitting || allocating || lib.busy || (unified && !setup.ready)}
            >
              {submitting ? '提交中…' : unified&&setup.direct?'发送并执行':smart||taskType==='smartText' ? '生成计划' : unified ? '预览计划' : '创建并启动'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
