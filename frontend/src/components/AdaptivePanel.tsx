import { keyedRows } from '../viewValues'
import { createContext, useContext, useState } from 'react'
import {
  core,
  learningChanges,
  nameOf,
  type Decision,
  type Experience,
  type ExperienceAction,
  type Task,
} from '../services/core'
import { OutcomePanel, sourceLabels } from './OutcomePanel'
import { SpeakerAvatar } from './NekoIcons'

const CurrentTask = createContext<Task | undefined>(undefined)
const labels: Record<string, string> = {
  plan_validation: '计划校验',
  independent_review: '独立审查',
  output_validation: '交付格式',
  node_test: '本地测试',
  browser_test: '页面验收',
  cancelled: '已取消',
  infrastructure: '连接或资源异常',
  unverified: '缺少证据',
  failed: '未通过',
  passed: '首次通过',
  frontend: '前端',
  backend: '后端',
  integrator: '集成',
  tester: '测试分析',
  unknown: '未分类',
  planning: '任务规划',
  planner: '规划',
  developer: '开发',
  researcher: '研究',
  reviewer: '审查',
  architect: '设计',
  feature_development: '功能开发',
  bug_fix: '修复',
  refactor: '重构',
  testing: '测试',
  research: '研究',
  docs: '文档',
  integration: '集成',
  other: '其他',
  low: '简单',
  medium: '中等',
  high: '复杂',
  capability: '能力',
  quota: '额度',
  economy: '费用',
  speed: '速度',
  history: '经验',
  quality: '质量优先',
  balanced: '均衡',
  observed: '实测',
  configured: '配置',
  prior: '默认',
  structured: '结构化能力',
}
const label = (key: string) => labels[key] ?? key
const time = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} 秒`)
const date = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false })

function Member({ id }: { id: string }) {
  return (
    <span className="exp-member">
      <SpeakerAvatar speaker={id} size={24} interactive={false} />
      {nameOf(id)}
    </span>
  )
}

function Comparison({ decision, goal }: { decision: Decision; goal: string }) {
  const d = decision
  return (
    <section className="exp-block">
      <strong>{goal}</strong> <small className="exp-version">v{d.planVersion}</small>
      <small>{d.reasons?.join(' · ')}</small>
      {d.candidates?.map((c) => {
        const renderSmallLabelC = () => {
          return (
            <small>
              能力来自{label(c.capabilitySource)}
              {c.speedSource === 'observed' && c.medianMs != null
                ? ` · 用时中位数 ${time(c.medianMs)}`
                : c.speedSource === 'configured'
                  ? ' · 使用预设速度'
                  : ''}
              {c.historySource !== 'observed' && c.effective.history != null && ' · 经验按中性分计算'}
              {c.lastEvidenceAt && ` · 最近记录 ${date(c.lastEvidenceAt)}`}
              {c.checkedAt && ` · 额度检查 ${date(c.checkedAt)}`}
            </small>
          )
        }
        return (
          <details key={c.agentId} className="exp-row">
            <summary>
              <Member id={c.agentId} /> {c.agentId === d.agentId && <b>已选</b>} {(100 * c.score).toFixed(2)}{' '}
              分
              <small>
                {c.historySource === 'disabled'
                  ? '已暂停学习'
                  : c.historySource === 'observed'
                    ? (c.origin ? `${sourceLabels[c.origin]} · ` : '') +
                      c.tasks +
                      ' 个同类任务 · 首次通过 ' +
                      (c.firstItems ?? c.first) +
                      ' 次 · 返工 ' +
                      c.reworks +
                      ' 次'
                    : c.tasks
                      ? `仅 ${c.tasks} 个同类任务，暂不计分`
                      : '暂无同类记录'}
              </small>
            </summary>
            <div className="exp-factors">
              {Object.entries(c.effective).map(([key, w]) => (
                <span key={key}>
                  {label(key)} {(100 * c.scores[key]).toFixed(1)} × {(100 * w).toFixed(1)}%
                </span>
              ))}
            </div>
            {c.bayes && c.historySource === 'observed' && (
              <small>
                贝叶斯平滑 · {c.bayes.versions} 个模型版本 · （{c.firstItems} + 3）/（{c.items} + 6）
              </small>
            )}
            {c.network && (
              <small>
                历史评分取原分 {(c.network.prior * 100).toFixed(1)} 的 70%，本机网络评分{' '}
                {(c.network.probability * 100).toFixed(1)} 的 30%。 训练 {c.network.training} 个任务，留出验证{' '}
                {c.network.testing} 个。
              </small>
            )}
            {c.economySource && (
              <small>
                {c.economySource === 'cost'
                  ? '实扣中位数 ¥' +
                    (c.medianMicros ?? 0) / 1e6 +
                    ' · ' +
                    c.costTasks +
                    ' 个任务 · 同组参考 ¥' +
                    (c.reference ?? 0) / 1e6
                  : c.economySource === 'token'
                    ? '用量中位数 ' +
                      c.medianTokens +
                      ' Token · ' +
                      c.tokenTasks +
                      ' 个任务 · 同组参考 ' +
                      c.reference +
                      ' Token'
                    : c.economySource === 'neutral'
                      ? '成本样本不足，使用同组中性值'
                      : '同类回执不足，费用只参考接入方式'}
              </small>
            )}
            {renderSmallLabelC()}
          </details>
        )
      })}
      {!!d.excluded?.length && (
        <small>未参与 · {d.excluded.map((c) => `${nameOf(c.agentId)}（${c.reason}）`).join('、')}</small>
      )}
    </section>
  )
}

function Snapshot({ task }: { task: Task }) {
  const s = task.orchestration
  const decisions = [...(s.decisions ?? [])].reverse()
  const used = new Set<string>()
  const rows = [{ id: 'planning', goal: '制定计划' }, ...(s.plan?.nodes ?? [])].flatMap((node) => {
    const handoff = s.handoffs?.[node.id]
    const d = handoff
      ? handoff.selection
      : decisions.find(
          (item) =>
            item.nodeId === node.id &&
            item.kind === 'selection' &&
            (node.id === 'planning' || item.agentId === s.assignments?.[node.id])
        )
    for (const candidate of d?.candidates ?? []) {
      if (candidate.historySource === 'observed' && candidate.effective.history)
        used.add(nameOf(candidate.agentId))
    }
    return d?.candidates?.length
      ? [<Comparison key={node.id} decision={d} goal={(handoff ? '接手 · ' : '') + node.goal} />]
      : []
  })
  const policy = decisions.find((d) => d.candidates?.length)
  if (!rows.length) return null
  return (
    <details className="exp-panel">
      <summary>为什么这样分工？ · {used.size ? '同类经验参与评分' : '暂无同类经验参与评分的记录'}</summary>
      {!!used.size && (
        <strong>历史表现参与了 {Array.from(used).join('、')} 的评分。展开步骤可核对任务数和权重。</strong>
      )}
      <small>
        {label(policy?.preference ?? 'balanced')} · {policy?.policyVersion} ·
        保留选人当时的分数。展开成员可看各项得分和权重，分数不代表成功率。
      </small>
      {rows}
    </details>
  )
}

const messages = {
  enable: '已恢复学习',
  disable: '已暂停学习',
  rebuild: '已按任务证据重算',
  reset: '已重置经验',
  mute: '已停用这条提醒',
  unmute: '已恢复按证据判断是否提醒',
}
const states = { active: '已启用', watching: '积累证据', resting: '暂不提醒', muted: '已停用' }
const networkState = { active: '参与分工', shadow: '仅观察', collecting: '积累样本', oneClass: '结果单一' }
function Networks({ report, source }: { report: Experience; source?: string }) {
  const rows = report.networks?.filter((n) => n.origin === source) ?? []
  return (
    <section className="exp-lessons exp-net" aria-label="本机决策网络">
      <strong>本机决策网络</strong>
      <small>
        每个成员按模型配置单独训练。至少 24
        个有验收依据的任务后，用最近一部分任务检验预测。只有误差降低，网络才占历史评分的 30%。
      </small>
      {!rows.length && <small>等待执行成员的首次验收结果。当前按原有规则分工。</small>}
      <div className="exp-list">
        {keyedRows(rows, (item) => [item.agentId, item.modelId]).map(({ item: n, rowKey }) => (
          <article key={rowKey}>
            <div className="exp-line">
              <span data-status={report.enabled ? n.status : 'paused'}>
                {report.enabled ? networkState[n.status] : '学习已暂停'}
              </span>
              <b>{nameOf(n.agentId)}</b> · {n.modelId}
            </div>
            <small>
              配置{' '}
              <span title={String(n.configVersion)}>
                {/^[a-f0-9]{64}$/.test(String(n.configVersion))
                  ? `${String(n.configVersion).slice(0, 10)}…`
                  : n.configVersion}
              </span>
              {n.modelVersion && ` · ${n.modelVersion}`} · 本版 {n.tasks} 个任务 · {n.hidden} 个隐藏单元
            </small>
            {!!n.pretrained && (
              <small>
                已预训练 · 日常任务 {n.personal} 次，工程实测 {n.pretrained - (n.personal ?? 0)} 次。 按{' '}
                {n.goals} 个目标计权，只用于初始化，不计入验证门槛。
              </small>
            )}
            {n.status === 'collecting' ? (
              <>
                <progress aria-label="已积累的任务数" max={n.minimum} value={n.tasks} />
                <small>还需 {n.minimum - n.tasks} 个任务才能开始验证。</small>
              </>
            ) : n.status === 'shadow' && n.testing == null ? (
              <small>正在准备本机验证，暂时使用历史通过率。</small>
            ) : n.status === 'oneClass' ? (
              <small>训练样本中只有一种结果，继续使用原有评分。</small>
            ) : (
              <details className="exp-recent">
                <summary>
                  训练 {n.training} 个 · 验证 {n.testing} 个 · {n.parameters} 个参数
                </summary>
                <div>
                  预测初稿能否通过的平均平方误差，越小越好。
                  <div className="exp-factors">
                    <span>历史通过率基准 {n.baseline?.toFixed(4)}</span>
                    <span>神经网络 {n.loss?.toFixed(4)}</span>
                    <span>混合评分 {n.blended?.toFixed(4)}</span>
                  </div>
                  <small>验证任务未参与本次训练。预测误差不代表实际返工率。</small>
                </div>
              </details>
            )}
          </article>
        ))}
      </div>
    </section>
  )
}
function Learning() {
  const [report, setReport] = useState<Experience>()
  const [agent, setAgent] = useState('')
  const [source, setSource] = useState('measured')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  async function update(action?: ExperienceAction, lessonId?: string) {
    setBusy(true)
    setNotice('')
    setConfirm(false)
    try {
      const next = await core.experience(
        action && report
          ? { action, lessonId, expectedRevision: report.revision, confirmed: action === 'reset' }
          : undefined
      )
      setReport(next)
      if (action && action !== 'mute' && action !== 'unmute')
        learningChanges.dispatchEvent(new Event('change'))
      if (!next.profiles.some((p) => p.agentId === agent)) setAgent('')
      if (action) setNotice(messages[action])
    } catch (e) {
      setNotice(`${e instanceof Error ? e.message : '无法读取成员经验'}。请收起再展开以刷新。`)
    } finally {
      setBusy(false)
    }
  }
  const origins = [
    ...new Set([...(report?.profiles ?? []), ...(report?.networks ?? [])].map((p) => p.origin ?? 'legacy')),
  ]
  const current = origins.find((key) => key === source) ?? origins[0]
  const profiles = report?.profiles.filter((p) => (p.origin ?? 'legacy') === current) ?? []
  const lessons = report?.lessons?.filter((l) => l.origin === current) ?? []
  const qualified = profiles.filter((p) => report && p.tasks >= report.minTasks && p.samples)
  const closest = Math.max(0, ...profiles.map((p) => p.tasks))
  const members = [...new Set(profiles.map((p) => p.agentId))]
  return (
    <details
      className="exp-panel"
      onToggle={(e) => {
        if (e.currentTarget.open && !busy) void update()
        if (!e.currentTarget.open) setConfirm(false)
      }}
    >
      <summary>成员经验 · 本机学习{report && !report.enabled && '已暂停'}</summary>
      {(busy || notice) && (
        <small aria-live="polite" aria-atomic="true">
          {busy ? '正在读取…' : notice}
        </small>
      )}
      {report && (
        <>
          <strong>
            {!report.enabled
              ? '已暂停记录和使用经验'
              : qualified.length
                ? `${qualified.length} 组经验可供选人。生成计划后，在「为什么这样分工」核对本次是否采用。`
                : '同类记录最多 ' +
                  closest +
                  ' 个，尚无经验参与历史评分。还需至少 ' +
                  Math.max(0, report.minTasks - closest) +
                  ' 个有验收证据的同类任务。'}
          </strong>
          <small>
            只计入通过独立审查或测试验证的结果。角色、职责、任务类型、账号和连接分别统计，模拟任务单独计算。
          </small>
          <small>
            同类任务至少 {report.minTasks} 个才参与历史评分。
            {report.strategy === 'bayes'
              ? '部分内置模型合并同系列小版本和推理档位，未确认账号的外部连接不参与评分。贝叶斯平滑分 =（首次通过项数 + 3）/（工作项数 + 6）。'
              : '预测模型另行验证，未达标时不参与分工。'}
          </small>
          <fieldset className="no-sources" aria-label="记录来源">
            {origins.map((key) => (
              <button
                type="button"
                key={key}
                aria-pressed={current === key}
                onClick={() => {
                  setSource(key)
                  setAgent('')
                }}
              >
                {sourceLabels[key]}
              </button>
            ))}
          </fieldset>
          {current && current !== 'measured' && <small>这组记录不影响实测任务的分工。</small>}
          {report.strategy !== 'bayes' && (
            <details className="exp-recent">
              <summary>高级详情 · 样本与预测验证</summary>
              <Networks report={report} source={current} />
            </details>
          )}
          <section className="exp-lessons" aria-label="易错项提醒">
            <strong>易错项提醒</strong>
            <small>
              同项目最近 8 个同类任务中，同一问题至少出现 2 次且有 1 次返工通过，才会在下次起草前提醒。连续 3
              次初稿通过或连续 2 次提醒后仍犯同样的错，会暂时停用。
            </small>
            {!lessons.length && <small>尚无可归因的易错项。自动测试和独立审查会提供依据。</small>}
            <div className="exp-list">
              {lessons.map((l) => (
                <article key={l.id}>
                  <div className="exp-line">
                    <span data-status={l.status}>{report.enabled ? states[l.status] : '学习已暂停'}</span>
                    {label(l.taskType)} · {label(l.duty)} · {l.kind}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => update(l.status === 'muted' ? 'unmute' : 'mute', l.id)}
                    >
                      {l.status === 'muted' ? '恢复提醒' : '停用提醒'}
                    </button>
                  </div>
                  <p>{l.text}</p>
                  <small>
                    近 {l.tasks} 个任务中出现 {l.failures} 次，返工通过 {l.repaired} 次
                  </small>
                  <details className="exp-recent">
                    <summary>依据与效果 · 累计提醒 {l.used} 次</summary>
                    <div>
                      最近任务 · {l.title}
                      <br />
                      {l.recent.map((r) => (
                        <small key={r.id}>出现问题 · {r.title || r.id}</small>
                      ))}
                      <span>
                        初稿通过　有此提醒 {l.used ? `${l.first} / ${l.used}` : '暂无'}　无提醒{' '}
                        {l.baseline ? `${l.baseFirst} / ${l.baseline}` : '暂无'}
                      </span>
                      <small>仅统计有验收依据的同类任务。难度与成员可能不同，差异不能直接归因于提醒。</small>
                    </div>
                  </details>
                </article>
              ))}
            </div>
          </section>
          {members.length > 1 && (
            <fieldset className="core-roster" aria-label="按成员筛选经验">
              {['', ...members].map((id) => (
                <button type="button" key={id} onClick={() => setAgent(id)} aria-pressed={agent === id}>
                  {id ? nameOf(id) : '全部成员'}
                </button>
              ))}
            </fieldset>
          )}
          {!members.length && <small>本版暂无任务记录。任务结束后，可在这里查看每位成员的验收表现。</small>}
          <div className="exp-list">
            {profiles
              .filter((p) => !members.includes(agent) || p.agentId === agent)
              .map((p) => (
                <section
                  className="exp-block"
                  key={JSON.stringify([
                    p.recent[0]?.attemptId,
                    p.agentId,
                    p.providerId,
                    p.modelId,
                    p.modelVersion,
                    p.configVersion,
                    p.role,
                    p.duty,
                    p.taskType,
                    p.difficulty,
                  ])}
                >
                  <div>
                    <Member id={p.agentId} /> {label(p.duty ?? p.role)}
                    {p.taskType !== 'planning' && p.taskType !== 'unknown' && ` · ${label(p.taskType)}`}
                    {!p.bayes && p.difficulty !== 'unknown' && ` · ${label(p.difficulty)}`}
                  </div>
                  <details className="exp-recent">
                    <summary>
                      {p.bayes && p.bayes.versions > 1 && <>合并 {p.bayes.versions} 个模型版本，最近使用 </>}
                      {p.modelId} · 配置详情
                    </summary>
                    <small style={{ overflowWrap: 'anywhere' }}>
                      {p.providerId} · {p.modelVersion ?? '版本未标明'} · {p.configVersion}
                    </small>
                  </details>
                  <div className="exp-stats">
                    <span>
                      {p.tasks} 个同类任务{p.tasks < report.minTasks && '（样本不足）'}
                    </span>
                    <span>
                      {p.samples
                        ? `首次通过 ${p.firstItems ?? p.first} / ${p.items ?? p.samples} 项`
                        : '尚无可判定结果'}
                    </span>
                    <span>返工通过 {p.assisted}</span>
                    <span>未通过 {p.failed}</span>
                  </div>
                  <small>
                    中位数 · 通过用时 {p.medianMs == null ? '—' : time(p.medianMs)} · Token{' '}
                    {p.medianTokens ?? '—'} · 实扣 {p.medianMicros == null ? '—' : `¥${p.medianMicros / 1e6}`}
                  </small>
                  {!!(p.infrastructure + p.cancelled + p.unverified) && (
                    <small>
                      未计分 · 连接或额度 {p.infrastructure} · 取消 {p.cancelled} · 缺少证据 {p.unverified}
                    </small>
                  )}
                  <details className="exp-recent">
                    <summary>最近记录 · {p.recent.length} 次</summary>
                    {p.recent.map((r) => (
                      <div key={r.attemptId}>
                        {r.title || r.taskId} ·{' '}
                        {r.outcome === 'passed' && r.rework ? '返工通过' : label(r.outcome)}
                        <small>
                          {date(r.at)} · v{r.planVersion} / {r.nodeId} ·{' '}
                          {label(r.source) === r.source && r.outcome === 'unverified'
                            ? '未计分'
                            : label(r.source)}
                        </small>
                      </div>
                    ))}
                  </details>
                </section>
              ))}
          </div>
          <details
            className="exp-recent"
            onToggle={(e) => {
              if (!e.currentTarget.open) setConfirm(false)
            }}
          >
            <summary>学习管理 · 暂停、重算与重置</summary>
            <div className="core-goals">
              {confirm ? (
                <>
                  <small>
                    清空成员经验、决策网络、提醒、选择习惯和语义索引？原任务和约定会保留。下次检索会重新生成约定向量。
                  </small>
                  <button type="button" key="keep" onClick={() => setConfirm(false)}>
                    保留经验
                  </button>
                  <button type="button" key="erase" className="exp-reset" onClick={() => update('reset')}>
                    确认重置全部经验
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => update(report.enabled ? 'disable' : 'enable')}
                  >
                    {report.enabled ? '暂停学习' : '恢复学习'}
                  </button>
                  <button type="button" disabled={busy} onClick={() => update('rebuild')}>
                    重算
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setNotice('')
                      setConfirm(true)
                    }}
                  >
                    重置
                  </button>
                </>
              )}
            </div>
          </details>
        </>
      )}
    </details>
  )
}

function Routing() {
  const task = useContext(CurrentTask)
  return task ? <Snapshot task={task} /> : <Learning />
}
function Costs() {
  const task = useContext(CurrentTask)
  return task ? <OutcomePanel key={task.id} task={task} label={label} /> : null
}

export default function AdaptivePanel({ task, costs }: { task?: Task; costs?: boolean }) {
  return <CurrentTask.Provider value={task}>{costs ? <Costs /> : <Routing />}</CurrentTask.Provider>
}
