import { ChangeCards, groupChanges } from './ChangeCards';
import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  GitBranch,
  GitFork,
  Globe,
  Monitor,
  PackageCheck,
  Play,
  RotateCcw,
  Send
} from 'lucide-react';
import {
  InlineComment,
  ModelCatalog,
  ReasoningEffort,
  RelayTask,
  ReviewChecklistItem
} from '../types/relay';
import { parseGptFileBlocks, relayApi } from '../services/api';
import { DEFAULT_GPT_MODEL, FISH_EFFORTS, friendlyModelName, levels } from '../services/models';
import { useLogs } from '../services/logs';
import { ask } from './interaction';
import { TeamReply, type OpenFile } from './LiveReply';
import { ModelPicker } from './ModelPicker';
import { Roster, Activity } from './Discussion';
import { ChibiAvatar, SpeakerAvatar, SceneArt } from './NekoIcons';
import { EventDrawer } from './NekoRail';

interface RelayPaneProps {
  task: RelayTask;
  nekoConfigured: boolean;
  catalog: ModelCatalog;
  backendOnline: boolean;
  inlineComments: InlineComment[];
  onCompleteNeko: (summary: string, needsFrontend: boolean) => Promise<void>;
  onHandoffToGpt: (target: 'desktop' | 'web' | 'codex', prompt: string) => Promise<void>;
  onLaunchFanout: (
    lanes: Array<{
      agentType: 'neko' | 'gpt';
      model: string;
      reasoningEffort?: ReasoningEffort;
    }>
  ) => Promise<void>;
  onCancel: () => Promise<void>;
  onResume: (model: string, port: number, fishReasoningEffort?: ReasoningEffort) => Promise<void>;
  onAdoptLane: (laneId: string) => Promise<void>;
  openFile: OpenFile;
  onOpenLaneDiff: (laneId: string) => void;
  onApplyGpt: (rawResponse: string, summary: string) => Promise<void>;
  onSubmitReview: (
    decision: 'approve' | 'reject_to_neko' | 'reject_to_gpt',
    note: string,
    checklist: ReviewChecklistItem[]
  ) => Promise<void>;
}

const PRESET_RACERS: Array<{
  key: string;
  label: string;
  agentType: 'neko' | 'gpt';
  model: string;
  effort?: ReasoningEffort;
}> = [
  {
    key: 'gpt:gpt-6.3-astra',
    label: '6.3-Astra',
    agentType: 'gpt',
    model: DEFAULT_GPT_MODEL,
    effort: 'high'
  },
  {
    key: 'gpt:gpt-6.2-sol',
    label: '6.2-Sol',
    agentType: 'gpt',
    model: 'gpt-6.2-sol',
    effort: 'medium'
  },
  {
    key: 'gpt:gpt-reserve',
    label: 'Reserve',
    agentType: 'gpt',
    model: 'gpt-reserve',
    effort: 'medium'
  },
  { key: 'neko:carbon', label: '碳猫猫', agentType: 'neko', model: 'carbon' },
  { key: 'neko:neon', label: '氖猫猫', agentType: 'neko', model: 'neon' },
  { key:'neko:helium', label:'氦猫猫',agentType:'neko',model:'helium' },
  { key: 'neko:hydrogen', label: '氢猫猫', agentType: 'neko', model: 'hydrogen' }
];

const TEAM_PHASES: Record<string, string> = {
  plan: '任务拆解',
  advise: '成员建议',
  consult: '实现建议',
  challenge: '交叉评议',
  resolve: '敲定方案',
  build: '执行实现',
  review: '代码审查',
  blocked: '已拦截',
  ready: '审查完成'
};

export const RelayPane: React.FC<RelayPaneProps> = ({
  task,
  nekoConfigured,
  backendOnline,
  inlineComments,
  onCompleteNeko,
  onHandoffToGpt,
  onLaunchFanout,
  onAdoptLane,
  onCancel,
  catalog,
  onResume,
  openFile,
  onOpenLaneDiff,
  onApplyGpt,
  onSubmitReview
}) => {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [showPromptBox, setShowPromptBox] = useState(false);
  const [handoffTab, setHandoffTab] = useState<'out' | 'in'>('out');
  const [editedNote, setReviewNote] = useState<string>();
  const [editedSummary, setNekoDraft] = useState<string>();
  const [marks, setMarks] = useState<Record<string, boolean>>({});
  const [gptRaw, setGptRaw] = useState('');
  const [selectedRacers, setSelectedRacers] = useState<string[]>([
    'gpt:gpt-6.3-astra',
    'gpt:gpt-6.2-sol'
  ]);
  const [showFanoutBar, setShowFanoutBar] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const logs = useLogs(task.id);
  const reviewNote = editedNote ?? task.reviewNote ?? '';
  const nekoDraft = editedSummary ?? task.nekoSummary ?? '';
  const checklist = task.reviewChecklist.map((c) => ({
    ...c,
    checked: task.stage === 'APPROVED' ? c.checked : (marks[c.id] ?? c.checked)
  }));

  useEffect(() => {
    setMarks({});
    setReviewNote(undefined);
    setNekoDraft(undefined);
    setShowPromptBox(false);
  }, [task.id, task.stage, task.winningLaneId]);

  const parsedBlocks = useMemo(() => parseGptFileBlocks(gptRaw), [gptRaw]);
  const nekoVariant = task.nekoModel || 'carbon';
  const nekoName =
    nekoVariant === 'neon' ? '氖猫猫' : nekoVariant === 'hydrogen' ? '氢猫猫' : nekoVariant === 'helium'?'氦猫猫':nekoVariant==='carbon'?'碳猫猫':'哈基米';
  const gptName = task.gptModel || DEFAULT_GPT_MODEL;
  const effortText = task.gptReasoningEffort
    ? levels[task.gptReasoningEffort] || task.gptReasoningEffort
    : '高';
  const lanes = task.lanes || [];
  const archived = task.stage === 'APPROVED';
  const running = Boolean(task.codexRunning || lanes.some((l) => l.status === 'RUNNING'));
  const team = task.team;

  const [nextModel, setNextModel] = useState('');
  const [nextPort, setNextPort] = useState(String(task.proxyPort || ''));
  const [nextFishEffort, setNextFishEffort] = useState<ReasoningEffort>(
    team?.fishReasoningEffort || 'high'
  );
  useEffect(() => {
    setNextModel('');
    setNextPort(String(task.proxyPort || ''));
    setNextFishEffort(team?.fishReasoningEffort || 'high');
  }, [task.id, team?.phase, task.proxyPort, team?.fishReasoningEffort]);
  const fishInTeam = Boolean(
    team &&
      (team.worker === 'dsh' ||
        team.planner === 'dsh' ||
        team.reviewer === 'dsh' ||
        team.members?.includes('dsh'))
  );

  const locked = archived || running || Boolean(team);

  const actionLock = React.useRef(false);
  const run = async (operation: () => Promise<void>) => {
    if (actionLock.current || busy) return;
    actionLock.current = true;
    setBusy(true);
    setErrMsg(null);
    try {
      await operation();
    } catch (e) {
      setErrMsg((e as Error).message);
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  };

  // 卡点模式下支持 Ctrl + Enter 一键放行给 GPT 姐姐
  useEffect(() => {
    if (task.legacyArchive || task.stage !== 'WAITING_HANDOFF_APPROVAL' || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        e.ctrlKey &&
        e.key === 'Enter' &&
        !(e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) &&
        !document.querySelector('[role="dialog"],dialog[open]')
      ) {
        e.preventDefault();
        void run(() => onHandoffToGpt('codex', task.handoffPrompt));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [task.stage, task.handoffPrompt, busy]);

  const toggleStep = (k: string) => setExpanded((prev) => ({ ...prev, [k]: !prev[k] }));
  const toggleRacer = (key: string) =>
    setSelectedRacers((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );

  const handleStartFanout = async () => {
    if (!selectedRacers.length) return;
    await run(async () => {
      const specs = selectedRacers
        .map((k) => PRESET_RACERS.find((r) => r.key === k))
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .map((r) => ({
          agentType: r.agentType,
          model: r.model,
          reasoningEffort: r.effort
        }));
      await onLaunchFanout(specs);
    });
  };

  // 计算标题、耗时与时间轴渐变进度高度
  const stageSpeaker = team && (team.solo ? team.worker :
    team.phase === 'review' ? team.reviewer :
    ['plan', 'resolve'].includes(team.phase) ? team.planner :
    team.phase === 'build' ? team.worker : undefined);
  const headline = useMemo(() => {
    if (team) {
      if (task.stage === 'APPROVED') return '团队协作已验收归档';
      if (task.stage === 'IN_REVIEW') return '团队完工啦，请指挥官终审';
      if (task.stage === 'FAILED')
        return team.paused ? `已在「${TEAM_PHASES[team.phase]}」暂停` : '本轮协作已结束';
      return `${team.solo ? '单 AI' : '团队协作'} · 正在${TEAM_PHASES[team.phase] || '执行'}`;
    }
    switch (task.stage) {
      case 'CREATED':
      case 'NEKO_WORKING':
        return `${nekoName}正在构思架构与前端`;
      case 'WAITING_HANDOFF_APPROVAL':
        return '猫猫交棒了，等你一句话';
      case 'GPT_WORKING':
        return running ? 'GPT 姐姐正在写后端' : '交接包就绪，准备派发给 GPT 姐姐';
      case 'SELECT_LANE':
        return '并行赛马冲线啦，请挑选优胜赛道';
      case 'IN_REVIEW':
        return '全部完工，请指挥官终审';
      case 'APPROVED':
        return '任务已圆满通过并归档';
      case 'FAILED':
      default:
        return '执行遇到阻碍，等待排障或重新派发';
    }
  }, [team, task.stage, nekoName, running]);

  const fillHeight = useMemo(() => {
    switch (task.stage) {
      case 'CREATED':
      case 'NEKO_WORKING':
        return '22%';
      case 'WAITING_HANDOFF_APPROVAL':
        return '42%';
      case 'GPT_WORKING':
      case 'SELECT_LANE':
      case 'FAILED':
        return '64%';
      case 'IN_REVIEW':
        return '86%';
      case 'APPROVED':
        return '100%';
    }
  }, [task.stage]);

  const timeMeta = useMemo(() => {
    const startMs = Date.parse(task.createdAt);
    const endMs = archived ? Date.parse(task.updatedAt) : Date.now();
    const startStr = Number.isFinite(startMs)
      ? new Date(startMs).toLocaleTimeString('zh-CN', {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit'
        })
      : '--:--';
    const mins = Number.isFinite(startMs)
      ? Math.max(1, Math.round((endMs - startMs) / 60000))
      : 1;
    return `开始于 ${startStr} · ${archived ? '历时' : '已用'} ${mins} 分钟`;
  }, [task.createdAt, task.updatedAt, archived]);

  const nekoArtifacts = task.artifacts.filter((a) => a.author === 'neko');
  const gptArtifacts = task.artifacts.filter((a) => a.author !== 'neko');
  const recentFiles = useMemo(() => {
    const fromLanes = lanes.flatMap((l) =>
      (l.writtenFiles || []).map((p) => ({ laneId: l.id, path: p }))
    );
    if (fromLanes.length) return fromLanes;
    return task.artifacts.map((a) => ({ laneId: '', path: a.path }));
  }, [lanes, task.artifacts]);

  const changeCards = groupChanges(recentFiles).map(([lane, paths]) => (
    <ChangeCards key={JSON.stringify([task.id, lane])} taskId={task.id} lane={lane}
      paths={[...paths]} online={backendOnline} open={openFile} showDiff={onOpenLaneDiff}
      revision={JSON.stringify([task.stage, ...paths, lane ? lanes.find(l => l.id === lane)?.updatedAt : task.artifacts.map(a => a.updatedAt)])} />
  ));

  const nekoStageActive = !team && (task.stage === 'CREATED' || task.stage === 'NEKO_WORKING');
  const nekoStageDone = !team && !nekoStageActive && task.topology !== 'fanout';
  const gateStageActive = !team && task.stage === 'WAITING_HANDOFF_APPROVAL';
  const workingStageActive =
    task.stage === 'GPT_WORKING' ||
    task.stage === 'SELECT_LANE' ||
    task.stage === 'FAILED';
  const gptStageDone = task.stage === 'IN_REVIEW' || task.stage === 'APPROVED';
  if(task.legacyArchive&&task.stage!=='APPROVED')return <div className="neko-stage-center has-drawer" style={{height:'100%'}}>
    <section className="pane-fill relay-pane-scroll" style={{padding:20,overflow:'auto',display:'block',overflowWrap:'anywhere'}}>
      <small>旧任务 · 只读历史 · {new Date(task.updatedAt).toLocaleString()}</small>
      <h3>{task.title}</h3><p style={{whiteSpace:'pre-wrap'}}>{task.command}</p>
      {team&&<><Roster task={task}/><Activity task={task}/></>}
      {[task.nekoSummary,task.handoffPrompt,task.gptSummary,...lanes.map(l=>l.summary)].map((summary,i)=>
        summary&&<p style={{whiteSpace:'pre-wrap'}} key={i}>{summary}</p>)}
      {changeCards}
    </section><EventDrawer events={task.timeline} backendOnline={backendOnline}/>
  </div>;
  const promptKb = ((task.handoffPrompt?.length || 0) / 1024).toFixed(1);

  return (
    <div className="neko-stage-center has-drawer" style={{ flex: 1, height: '100%' }}>
      <div className="pane-fill relay-pane-scroll">
        <div className="neko-pipeline-wrap">
          {errMsg && (
            <div className="orca-alert action-error" role="alert" style={{ marginBottom: 14 }}>
              {errMsg}
            </div>
          )}

          {/* 顶部流水线大标题 + 时间 */}
          <div className="neko-pl-header">
            {archived && <SceneArt scene="approved" />}
            {task.stage === 'FAILED' && !team?.paused && <SceneArt scene="error" />}
            <div>
              <div className="neko-sec-label">编排流水线</div>
              <div className="neko-pl-headline">{headline}</div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span style={{ fontSize: 12, color: 'var(--fg-2)' }}>{timeMeta}</span>
              {!locked && task.stage !== 'SELECT_LANE' && (
                <button
                  type="button"
                  className="btn-orca"
                  style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
                  onClick={() => setShowFanoutBar((v) => !v)}
                >
                  <GitFork size={12} /> 赛马面板
                </button>
              )}
            </div>
          </div>

          {/* 可选展开的并行赛马快速发射器 */}
          {showFanoutBar && !locked && task.stage !== 'SELECT_LANE' && (
            <div className="neko-card neko-fade" style={{ marginBottom: 16 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
                <strong style={{ fontSize: 12.5 }}>⇄ Worktree 并行赛马 (Fan-Out)</strong>
                <small style={{ color: 'var(--fg-2)', fontSize: 11.5 }}>
                  每条赛道拥有独立分支，采纳前自动校验冲突
                </small>
              </div>
              <div className="fanout-launcher">
                <div className="racer-pills">
                  {PRESET_RACERS.map((r) => {
                    const active = selectedRacers.includes(r.key);
                    return (
                      <button
                        key={r.key}
                        type="button"
                        className={`racer-pill ${active ? 'is-on' : ''} type-${r.agentType}`}
                        disabled={r.agentType === 'neko' && !nekoConfigured}
                        onClick={() => toggleRacer(r.key)}
                      >
                        {r.label}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  className="btn-orca btn-orca-teal"
                  disabled={busy || selectedRacers.length === 0}
                  onClick={() => void handleStartFanout()}
                >
                  <Play size={12} /> 并行派发 ({selectedRacers.length})
                </button>
              </div>
            </div>
          )}

          {/* 竖向连线时间轴 */}
          <div className="neko-pl">
            <div className="neko-pl-fill" style={{ height: fillHeight }} />

            {/* 节点 1：你 · 发令 */}
            <div className="neko-step is-done">
              <div className="neko-node" style={{ borderColor: 'rgba(252,209,106,.35)' }}>
                <img
                  src="/sprites/star-gem.webp"
                  alt="指挥官"
                  style={{ width: 22, height: 22, objectFit: 'contain' }}
                />
              </div>
              <button
                type="button"
                className="neko-mini-row"
                onClick={() => toggleStep('cmd')}
              >
                <strong style={{ color: 'var(--fg-0)', fontWeight: 600 }}>你 · 发令</strong>
                <span className="neko-mini-sub">{task.command}</span>
                <span className="neko-chip c-gold">指挥官</span>
                <span style={{ color: 'var(--fg-2)' }}>{expanded.cmd ? '▾' : '▸'}</span>
              </button>
              {expanded.cmd && (
                <div className="neko-mini-body neko-fade">{task.command}</div>
              )}
            </div>

            {/* 节点 2A：第一棒猫猫（进行中） */}
            {nekoStageActive && (
              <div className="neko-step">
                <div className="neko-node" style={{ borderColor: 'var(--pink)' }}>
                  <ChibiAvatar
                    character="neko"
                    nekoVariant={nekoVariant}
                    working
                    size={30}
                  />
                </div>
                <div className="neko-stage-card card-neko">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="neko-chip c-neko">
                      <i className="neko-dot neko-pulse" />
                      {nekoName} · {task.needsFrontend ? '架构与前端' : '纯架构契约'}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--fg-2)' }}>第一棒研发中</span>
                    <button
                      type="button"
                      className="btn-orca ml-auto"
                      style={{ height: 26, fontSize: 11.5 }}
                      disabled={!backendOnline || busy}
                      onClick={() =>
                        void run(() =>
                          relayApi.openInLocalSystem(backendOnline, task.id, {
                            mode: 'explorer',
                            relPath: '.relay/NEKO_BRIEF.md'
                          })
                        )
                      }
                    >
                      定位派单书
                    </button>
                  </div>

                  {backendOnline && !nekoConfigured && (
                    <div className="orca-note" style={{ marginTop: 10 }}>
                      当前为文件协作模式：猫猫读取工作区内的 <code>.relay/NEKO_BRIEF.md</code>{' '}
                      完成后可自动回调，或在下方填写摘要直接交棒～
                    </div>
                  )}

                  <textarea
                    rows={3}
                    className="orca-input"
                    style={{ marginTop: 12, borderRadius: 11, background: 'var(--bg-0)' }}
                    placeholder="写下猫猫第一棒交付摘要（可自动回调上报或手动填写）…"
                    value={nekoDraft}
                    onChange={(e) => setNekoDraft(e.target.value)}
                  />

                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
                    <button
                      type="button"
                      className="btn-orca btn-neko"
                      style={{ height: 34, padding: '0 16px' }}
                      disabled={busy}
                      onClick={() =>
                        void run(() =>
                          onCompleteNeko(
                            nekoDraft || `${nekoName}已完成架构设计与前端第一棒。`,
                            task.needsFrontend
                          )
                        )
                      }
                    >
                      ✓ 提交第一棒并生成交接包
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* 节点 2B：第一棒猫猫（已交棒折叠行） */}
            {nekoStageDone && (
              <div className="neko-step is-done">
                <div className="neko-node">
                  <ChibiAvatar
                    character="neko"
                    nekoVariant={nekoVariant}
                    ring
                    size={30}
                  />
                </div>
                <button
                  type="button"
                  className="neko-mini-row"
                  onClick={() => toggleStep('neko')}
                >
                  <strong style={{ color: 'var(--fg-0)', fontWeight: 600 }}>
                    {nekoName} · 架构与前端
                  </strong>
                  <span className="neko-mini-sub">
                    {task.nekoSummary || '未记录交接摘要'}
                  </span>
                  <span className="neko-chip c-neko">
                    {nekoArtifacts.length} 文件
                  </span>
                  <span style={{ color: 'var(--fg-2)' }}>{expanded.neko ? '▾' : '▸'}</span>
                </button>
                {expanded.neko && (
                  <div className="neko-mini-body neko-fade">
                    {task.nekoSummary || '未记录交接摘要。'}
                  </div>
                )}
              </div>
            )}

            {/* 节点 3A：卡点模式 · 待你放行发光金卡 */}
            {gateStageActive && (
              <div className="neko-step">
                <div className="neko-node" style={{ borderColor: 'var(--gold)' }}>
                  <span>🔔</span>
                </div>
                <div className="neko-stage-card card-gate">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="neko-chip c-gold">
                      <i className="neko-dot neko-pulse" />
                      待你放行
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--fg-2)' }}>
                      卡点模式 · 交接包已生成
                    </span>
                  </div>

                  <div style={{ marginTop: 11, fontSize: 15, fontWeight: 600 }}>
                    {nekoName}把交接包递过来了，要转给 {gptName} 吗？
                  </div>

                  <div className="gate-stats-grid">
                    <div className="gate-stat-tile">
                      <div>第一棒产物</div>
                      <strong>{task.artifacts.length}</strong>
                    </div>
                    <div className="gate-stat-tile">
                      <div>验收清单</div>
                      <strong>
                        {checklist.length}{' '}
                        <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--fg-2)' }}>
                          项
                        </span>
                      </strong>
                    </div>
                    <div className="gate-stat-tile">
                      <div>交接包</div>
                      <strong>
                        {promptKb}{' '}
                        <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--fg-2)' }}>
                          KB
                        </span>
                      </strong>
                    </div>
                  </div>

                  <div
                    style={{
                      marginTop: 14,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap'
                    }}
                  >
                    <button
                      type="button"
                      className="btn-orca btn-orca-gold"
                      style={{ height: 34, padding: '0 16px' }}
                      disabled={busy}
                      onClick={() =>
                        void run(() => onHandoffToGpt('codex', task.handoffPrompt))
                      }
                    >
                      ✓ 放行给 {gptName}
                    </button>
                    <button
                      type="button"
                      className="btn-orca"
                      style={{ height: 34 }}
                      onClick={() => setShowPromptBox((v) => !v)}
                    >
                      {showPromptBox ? '收起交接包' : '查看交接包 / 手动回填'}
                    </button>
                    <span
                      style={{
                        marginLeft: 'auto',
                        fontSize: 11.5,
                        color: 'var(--fg-2)'
                      }}
                    >
                      Ctrl + Enter 放行
                    </span>
                  </div>

                  {showPromptBox && (
                    <HandoffInspector
                      task={task}
                      gptName={gptName}
                      busy={busy}
                      copied={copied}
                      setCopied={setCopied}
                      handoffTab={handoffTab}
                      setHandoffTab={setHandoffTab}
                      gptRaw={gptRaw}
                      setGptRaw={setGptRaw}
                      parsedCount={parsedBlocks.length}
                      onHandoffToGpt={onHandoffToGpt}
                      onApplyGpt={onApplyGpt}
                      run={run}
                    />
                  )}
                </div>
              </div>
            )}

            {/* 节点 3B：GPT 姐姐 / 团队 / 赛马 正在工作或待处理薄荷绿卡 */}
            {workingStageActive && (
              <div className="neko-step">
                <div
                  className="neko-node"
                  style={{
                    borderColor:
                      task.stage === 'FAILED' ? 'var(--bad)' : 'var(--mint)'
                  }}
                >
                  <SpeakerAvatar speaker={team ? stageSpeaker || '工坊' : 'gpt'} fallbackVariant={nekoVariant} working={running} size={30} />
                </div>
                <div className="neko-stage-card card-working">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap'
                    }}
                  >
                    <span
                      className={`neko-chip ${task.stage === 'FAILED' ? 'c-bad' : 'c-gpt'}`}
                    >
                      {running && <i className="neko-dot neko-pulse" />}
                      {team
                        ? `${team.solo ? '单 AI' : '协作开发'} · ${TEAM_PHASES[team.phase] || team.phase}`
                        : task.stage === 'SELECT_LANE'
                          ? '赛马待选优'
                          : 'GPT 姐姐 · 后端收尾'}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--fg-2)' }}>
                      {team ? stageSpeaker ? friendlyModelName(stageSpeaker) : '团队' : gptName + ' · ' + effortText}
                    </span>

                    {backendOnline && (running || task.stage === 'SELECT_LANE') && (
                      <button
                        type="button"
                        className="btn-orca btn-orca-ghost ml-auto"
                        style={{ height: 26, fontSize: 11.5 }}
                        disabled={busy}
                        onClick={async () => {
                          if (
                            await ask(
                              '放弃本轮结果并保留赛道文件？已派发的猫猫会话可能仍会继续运行。'
                            )
                          ) {
                            void run(onCancel);
                          }
                        }}
                      >
                        暂停 / 放弃本轮
                      </button>
                    )}
                  </div>

                  {task.stage === 'SELECT_LANE' && (
                    <div className="orca-note" style={{ marginTop: 10 }}>
                      多赛道已完成竞速！请点击下方赛道「查看 Diff」对比，再选择最优赛道采纳合并喵～
                    </div>
                  )}

                  {task.stage === 'FAILED' && (
                    <div className="orca-alert" style={{ marginTop: 10 }}>
                      {team
                        ? team.paused
                          ? '已暂停，未自动重试或切换模型。可在下方选模型继续。'
                          : '本轮已结束，请根据审查意见新建更小的任务。'
                        : '执行未完成。请检查下方日志或重新派发交接包。'}
                    </div>
                  )}

                  {/* 团队详情与断点续跑 */}
                  {team && (
                    <div className="team-box" style={{ marginTop: 12, background: 'var(--bg-0)' }}>
                      <TeamReply task={task} open={openFile} />
                      <Roster task={task} />
                      <small>
                        已请求 {team.calls} 次 ·{' '}
                        {team.cap ? `上限 ${team.cap} 次` : '不限次数'} · 返工 {team.fixes}/
                        {team.maxFixes} 次 · {team.files.join(' · ')}
                        {fishInTeam && (
                          <>
                            {' '}
                            · 大肥鱼档位{' '}
                            {levels[team.fishReasoningEffort || 'high'] ||
                              team.fishReasoningEffort ||
                              'high'}
                          </>
                        )}
                      </small>
                      {team.lessons?.map((note, i) => (
                        <div className="team-msg" key={'history' + i}>
                          <b>项目经验</b> {note}
                        </div>
                      ))}
                      <Activity task={task} />
                      {team.paused && task.stage === 'FAILED' && (
                        <div style={{ marginTop: 6 }}>
                          <strong>从「{TEAM_PHASES[team.phase]}」继续</strong>
                          <div className="mini-row" style={{ marginTop: 6 }}>
                            {team.members ? (
                              <select
                                className="slim-select flex-1"
                                value={nextModel}
                                onChange={(e) => setNextModel(e.target.value)}
                              >
                                <option value="">沿用原模型</option>
                                {team.members.map((m) => (
                                  <option key={m} value={m}>
                                    {friendlyModelName(m)}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <>
                                <ModelPicker
                                  catalog={catalog}
                                  model={nextModel}
                                  onModel={setNextModel}
                                  port={Number(nextPort)}
                                  disabled={busy}
                                  label="续跑模型"
                                  emptyLabel="沿用原模型"
                                />
                                {nextModel && (
                                  <button
                                    type="button"
                                    className="btn-orca"
                                    onClick={() => setNextModel('')}
                                  >
                                    重置
                                  </button>
                                )}
                              </>
                            )}
                            <input
                              className="orca-input"
                              aria-label="代理端口"
                              type="number"
                              style={{ width: 104 }}
                              value={nextPort}
                              placeholder="默认网络"
                              onChange={(e) => setNextPort(e.target.value)}
                            />
                            {fishInTeam && (
                              <select
                                className="slim-select"
                                aria-label="大肥鱼思考档位"
                                value={nextFishEffort}
                                onChange={(e) =>
                                  setNextFishEffort(e.target.value as ReasoningEffort)
                                }
                              >
                                {FISH_EFFORTS.map((level) => (
                                  <option key={level} value={level}>
                                    {levels[level] || level}
                                  </option>
                                ))}
                              </select>
                            )}
                            <button
                              type="button"
                              className="btn-orca btn-orca-teal"
                              disabled={busy}
                              onClick={() =>
                                void run(() =>
                                  onResume(nextModel, Number(nextPort), nextFishEffort)
                                )
                              }
                            >
                              继续
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* 实时流式执行预览窗（非团队模式或 Codex 直连运行中） */}
                  {!team && (running || logs.length > 0) && (
                    <div className="neko-stream-box">
                      {logs.slice(-6).map((l) => (
                        <div key={l.id}>
                          <span style={{ color: 'var(--fg-2)' }}>› </span>
                          <span
                            style={{
                              color:
                                l.stream === 'stderr'
                                  ? 'var(--bad)'
                                  : l.stream === 'system'
                                    ? 'var(--mint)'
                                    : undefined
                            }}
                          >
                            {l.text}
                          </span>
                        </div>
                      ))}
                      {running && (
                        <>
                          <div>
                            <span style={{ color: 'var(--fg-2)' }}>› </span>
                            正在流式执行并校验产物
                            <span className="neko-caret" />
                          </div>
                          <div className="neko-shimmer" style={{ width: '68%' }} />
                          <div className="neko-shimmer" style={{ width: '44%' }} />
                        </>
                      )}
                    </div>
                  )}

                  {/* 并行赛道表 */}
                  <LanesTable
                    task={task}
                    busy={busy}
                    onOpenLaneDiff={onOpenLaneDiff}
                    onAdoptLane={(id) => run(() => onAdoptLane(id))}
                  />

                  {changeCards}

                  {/* 非运行态手动派发与粘贴回填 */}
                  {!running && !lanes.length && !team && (
                    <HandoffInspector
                      task={task}
                      gptName={gptName}
                      busy={busy}
                      copied={copied}
                      setCopied={setCopied}
                      handoffTab={handoffTab}
                      setHandoffTab={setHandoffTab}
                      gptRaw={gptRaw}
                      setGptRaw={setGptRaw}
                      parsedCount={parsedBlocks.length}
                      onHandoffToGpt={onHandoffToGpt}
                      onApplyGpt={onApplyGpt}
                      run={run}
                    />
                  )}
                </div>
              </div>
            )}

            {/* 节点 3C：GPT 姐姐已完成折叠行（进入终审或归档后） */}
            {gptStageDone && (
              <div className="neko-step is-done">
                <div className="neko-node">
                  <SpeakerAvatar speaker={team ? team.solo ? team.worker : '工坊' : 'gpt'} fallbackVariant={nekoVariant} ring size={30} />
                </div>
                <button
                  type="button"
                  className="neko-mini-row"
                  onClick={() => toggleStep('gpt')}
                >
                  <strong style={{ color: 'var(--fg-0)', fontWeight: 600 }}>
                    {team ? team.solo ? friendlyModelName(team.worker) : '团队协作 · 实现与审查' : 'GPT 姐姐 · 后端收尾'}
                  </strong>
                  <span className="neko-mini-sub">
                    {task.gptSummary || '未记录交付摘要'}
                  </span>
                  <span className="neko-chip c-gpt">
                    {gptArtifacts.length || recentFiles.length} 文件
                  </span>
                  <span style={{ color: 'var(--fg-2)' }}>{expanded.gpt ? '▾' : '▸'}</span>
                </button>
                {expanded.gpt && (
                  <div className="neko-mini-body neko-fade">
                    {team && <><Roster task={task} /><Activity task={task} /></>}
                    <div>{task.gptSummary || '未记录交付摘要。'}</div>
                    {lanes.length > 0 && (
                      <LanesTable
                        task={task}
                        busy={busy}
                        onOpenLaneDiff={onOpenLaneDiff}
                        onAdoptLane={(id) => run(() => onAdoptLane(id))}
                      />
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 节点 3D：卡点或第一棒期间的 GPT 待命占位行 */}
            {(nekoStageActive || gateStageActive) && (
              <div className="neko-step is-pending">
                <div className="neko-node">
                  <ChibiAvatar character="gpt" muted interactive={false} size={30} />
                </div>
                <div className="neko-mini-row" style={{ cursor: 'default' }}>
                  <strong style={{ fontWeight: 600 }}>GPT 姐姐 · 后端收尾</strong>
                  <span className="neko-mini-sub">
                    {gateStageActive ? '等待指挥官放行' : '等待猫猫第一棒交接'}
                  </span>
                </div>
              </div>
            )}

            {/* 节点 4：终审 · 指挥官 */}
            {gptStageDone ? (
              <div className="neko-step">
                <div className="neko-node" style={{ borderColor: 'var(--lav)' }}>
                  <span>👑</span>
                </div>
                <div className="neko-stage-card card-review">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap'
                    }}
                  >
                    <span className="neko-chip c-lav">
                      {archived ? '✓ 已归档 · 指挥官' : '👑 终审 · 指挥官'}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--fg-2)' }}>
                      {recentFiles.length} 个产物
                      {task.delivery?.passed
                        ? task.delivery.checks
                          ? ` · 语法检查 ${task.delivery.checks}/${task.delivery.checks} 通过`
                          : ' · 交付就绪'
                        : ''}
                    </span>
                    {inlineComments.length > 0 && (
                      <span className="neko-chip c-gold ml-auto">
                        附带 {inlineComments.length} 条 Diff 行批注
                      </span>
                    )}
                  </div>

                  {changeCards}
                  {!archived && backendOnline && !task.delivery?.passed && (
                    <div className="orca-alert" style={{ marginTop: 10 }}>
                      交付无效或缺少语法检查记录，请打回重新提交。
                    </div>
                  )}

                  <div className="neko-checks-grid">
                    {checklist.map((c) => (
                      <label key={c.id} className="neko-ck-row">
                        <input
                          type="checkbox"
                          disabled={archived || busy}
                          checked={c.checked}
                          onChange={() =>
                            setMarks((prev) => ({ ...prev, [c.id]: !c.checked }))
                          }
                        />
                        <span style={{ color: c.checked ? 'var(--fg-0)' : undefined }}>
                          {c.label}
                        </span>
                      </label>
                    ))}
                  </div>

                  {!archived ? (
                    <>
                      <textarea
                        rows={2}
                        className="orca-input"
                        style={{ borderRadius: 11, background: 'var(--bg-0)' }}
                        placeholder="写点终审意见或打回修改要求（可选）…"
                        value={reviewNote}
                        onChange={(e) => setReviewNote(e.target.value)}
                      />
                      <div
                        style={{
                          marginTop: 12,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flexWrap: 'wrap'
                        }}
                      >
                        <button
                          type="button"
                          className="btn-orca btn-orca-lav"
                          style={{ height: 34, padding: '0 16px' }}
                          disabled={
                            busy ||
                            !checklist.length ||
                            checklist.some((c) => !c.checked) ||
                            (backendOnline && !task.delivery?.passed)
                          }
                          onClick={() =>
                            void run(() => onSubmitReview('approve', reviewNote, checklist))
                          }
                        >
                          <CheckCircle2 size={14} /> 通过并归档
                        </button>
                        {!team && (
                          <button
                            type="button"
                            className="btn-orca"
                            style={{ height: 34 }}
                            disabled={busy}
                            onClick={() =>
                              void run(() =>
                                onSubmitReview('reject_to_neko', reviewNote, checklist)
                              )
                            }
                          >
                            <RotateCcw size={12} /> 打回猫猫
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-orca"
                          style={{ height: 34 }}
                          disabled={busy}
                          onClick={async () => {
                            if (
                              !team ||
                              (await ask('按当前意见新开一轮协作并重新计次？'))
                            ) {
                              void run(() =>
                                onSubmitReview('reject_to_gpt', reviewNote, checklist)
                              );
                            }
                          }}
                        >
                          <Send size={12} /> {team ? '新一轮协作' : '打回 GPT'}
                        </button>
                        <span
                          style={{
                            marginLeft: 'auto',
                            fontSize: 11.5,
                            color: 'var(--fg-2)'
                          }}
                        >
                          已勾选 {checklist.filter((c) => c.checked).length} /{' '}
                          {checklist.length}
                        </span>
                      </div>
                    </>
                  ) : (
                    reviewNote && (
                      <div className="orca-note" style={{ marginTop: 6 }}>
                        <strong>指挥官终审评语：</strong>
                        {reviewNote}
                      </div>
                    )
                  )}
                </div>
              </div>
            ) : (
              <div className="neko-step is-pending">
                <div className="neko-node">
                  <span style={{ color: 'var(--fg-2)', fontSize: 13 }}>✓</span>
                </div>
                <div className="neko-mini-row" style={{ cursor: 'default' }}>
                  <strong style={{ fontWeight: 600 }}>终审</strong>
                  <span className="neko-mini-sub">完成后自动进入验收</span>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 底部毛玻璃可折叠事件抽屉 */}
      <EventDrawer events={task.timeline} backendOnline={backendOnline} />
    </div>
  );
};

function HandoffInspector({
  task,
  gptName,
  busy,
  copied,
  setCopied,
  handoffTab,
  setHandoffTab,
  gptRaw,
  setGptRaw,
  parsedCount,
  onHandoffToGpt,
  onApplyGpt,
  run
}: {
  task: RelayTask;
  gptName: string;
  busy: boolean;
  copied: boolean;
  setCopied: (v: boolean) => void;
  handoffTab: 'out' | 'in';
  setHandoffTab: (t: 'out' | 'in') => void;
  gptRaw: string;
  setGptRaw: (s: string) => void;
  parsedCount: number;
  onHandoffToGpt: RelayPaneProps['onHandoffToGpt'];
  onApplyGpt: RelayPaneProps['onApplyGpt'];
  run: (fn: () => Promise<void>) => Promise<void>;
}) {
  return (
    <div
      style={{
        marginTop: 14,
        paddingTop: 12,
        borderTop: '1px solid var(--line)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10
      }}
    >
      <div className="block-head">
        <div className="inline-tabs">
          <button
            type="button"
            className={handoffTab === 'out' ? 'is-on' : ''}
            onClick={() => setHandoffTab('out')}
          >
            1. 交接给 {gptName}
          </button>
          <button
            type="button"
            className={handoffTab === 'in' ? 'is-on' : ''}
            onClick={() => setHandoffTab('in')}
          >
            2. 手动粘贴回填
          </button>
        </div>
        <button
          type="button"
          className="btn-orca"
          style={{ height: 26, fontSize: 11.5 }}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await navigator.clipboard.writeText(task.handoffPrompt);
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            })
          }
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? '已复制' : '复制交接包'}
        </button>
      </div>

      {handoffTab === 'out' ? (
        <>
          <pre className="orca-pre" style={{ background: 'var(--bg-0)', borderRadius: 10 }}>
            {task.handoffPrompt || '(交接包将在第一棒完成后生成)'}
          </pre>
          <div className="bar-actions">
            <button
              type="button"
              className="btn-orca btn-orca-teal"
              disabled={busy}
              onClick={() => void run(() => onHandoffToGpt('codex', task.handoffPrompt))}
            >
              <Play size={12} />{' '}
              {task.topology === 'hybrid'
                ? '按配置启动并行赛道'
                : `Codex 直连 ${gptName} 自动执行`}
            </button>
            <button
              type="button"
              className="btn-orca"
              onClick={() => {
                void run(() => onHandoffToGpt('web', task.handoffPrompt));
                setHandoffTab('in');
              }}
            >
              <Globe size={12} /> 网页版 <ExternalLink size={11} />
            </button>
            <button
              type="button"
              className="btn-orca"
              onClick={() => {
                void run(() => onHandoffToGpt('desktop', task.handoffPrompt));
                setHandoffTab('in');
              }}
            >
              <Monitor size={12} /> 桌面端
            </button>
          </div>
        </>
      ) : (
        <>
          <textarea
            rows={6}
            className="orca-input mono"
            style={{ background: 'var(--bg-0)', borderRadius: 10 }}
            placeholder="粘贴包含 <<<FILE: path>>> ... <<<END_FILE>>> 的回复…"
            value={gptRaw}
            onChange={(e) => setGptRaw(e.target.value)}
          />
          <div className="row-between">
            <span className="mono-dim">已识别 {parsedCount} 个文件块</span>
            <button
              type="button"
              className="btn-orca btn-orca-teal"
              disabled={busy || !gptRaw.trim()}
              onClick={() =>
                void run(async () => {
                  await onApplyGpt(gptRaw, '');
                  setGptRaw('');
                })
              }
            >
              <PackageCheck size={13} /> 解包落盘并进入终审
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function LanesTable({
  task,
  busy,
  onOpenLaneDiff,
  onAdoptLane
}: Pick<RelayPaneProps, 'task' | 'onOpenLaneDiff' | 'onAdoptLane'> & { busy: boolean }) {
  const lanes = task.lanes || [],
    team = task.team;
  if (!lanes.length) return null;
  return (
    <div className="lanes-table" style={{ marginTop: 10 }}>
      {lanes.map((ln) => (
        <div key={ln.id} className={`lane-row status-${ln.status.toLowerCase()}`}>
          <div className="lane-main">
            <SpeakerAvatar
              speaker={team?.worker || ln.model}
              fallbackVariant={task.nekoModel || 'carbon'}
              working={ln.status === 'RUNNING'}
              size={24}
            />
            <strong>{ln.label}</strong>
            {ln.status === 'FAILED' && (
              <span title={ln.summary}>{ln.summary?.slice(0, 80)}</span>
            )}
            {ln.branch && (
              <code className="branch-tag">
                <GitBranch size={11} /> {ln.branch}
              </code>
            )}
            <span className={`lane-badge badge-${ln.status.toLowerCase()}`}>
              {ln.status}
            </span>
          </div>

          <div className="lane-actions">
            <button
              type="button"
              className="btn-orca"
              onClick={() => onOpenLaneDiff(ln.id)}
            >
              查看 Diff
            </button>
            {((ln.status === 'DONE' && task.stage === 'SELECT_LANE') ||
              ln.status === 'ADOPTED') && (
              <button
                type="button"
                className="btn-orca btn-orca-teal"
                disabled={busy || ln.status === 'ADOPTED'}
                onClick={() => onAdoptLane(ln.id)}
              >
                <Check size={12} /> {ln.status === 'ADOPTED' ? '已采纳' : '采纳合并'}
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
