import type React from 'react'
import { useMemo, useState } from 'react'
import { FolderOpen, TerminalSquare } from 'lucide-react'
import type { RelayTask, TaskStage } from '../types/relay'
import { relayApi } from '../services/api'
import { useSharedQuota } from '../services/watchQuota'
import { DEFAULT_GPT_MODEL, friendlyModelName, levels } from '../services/models'
import { ChibiAvatar, SpeakerAvatar, resolveSpeakerVisual } from './NekoIcons'
import { agentNames } from './CoreWorkbench'
import { nameOf, coreLabel, type Task } from '../services/core'
import { TaskMemory } from './ProjectMemory'

export function taskMembers(task: RelayTask): string[] {
  const team = task.team
  const gpt = task.gptModel || DEFAULT_GPT_MODEL
  if (!team)
    return task.topology === 'fanout' && task.lanes?.length
      ? [...new Set(task.lanes.map((lane) => lane.model))]
      : ['neko', gpt]
  if (team.solo) return [team.worker]
  return [
    ...new Set(
      team.members?.length ? team.members : [team.planner || gpt, team.worker, team.reviewer || gpt]
    ),
  ]
}

export function stageChipMeta(task: RelayTask): { cls: string; text: string; pulse?: boolean } {
  if (task.team?.paused) return { cls: 'c-gold', text: '已暂停' }
  const running = task.codexRunning || Boolean(task.lanes?.some((l) => l.status === 'RUNNING'))
  const stage: TaskStage = task.stage
  if (stage === 'NEKO_WORKING' || stage === 'CREATED') {
    return { cls: 'c-neko', text: '猫猫研发', pulse: true }
  }
  if (stage === 'WAITING_HANDOFF_APPROVAL') {
    return { cls: 'c-gold', text: '待你放行', pulse: true }
  }
  if (stage === 'GPT_WORKING') {
    return {
      cls: 'c-gpt',
      text: task.team ? '团队执行中' : running ? 'GPT 研发中' : '待派发 GPT',
      pulse: running || Boolean(task.team),
    }
  }
  if (stage === 'SELECT_LANE') {
    return { cls: 'c-gold', text: '待选优胜赛道', pulse: true }
  }
  if (stage === 'IN_REVIEW') {
    return { cls: 'c-lav', text: '👑 待终审' }
  }
  if (stage === 'REJECTED') return { cls: 'c-lav', text: '已结束，未采纳' }
  if (stage === 'APPROVED') {
    return { cls: 'c-ok', text: '已通过' }
  }
  return { cls: 'c-bad', text: task.team?.paused ? '已暂停' : '执行失败' }
}

function fmtPct(v: number): string {
  const rounded = Math.max(0, Math.min(100, Math.round(v * 10) / 10))
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}

export const NekoRail: React.FC<{
  task: RelayTask
  coreTask?: Task
  backendOnline: boolean
}> = ({ task, coreTask, backendOnline }) => {
  const state = coreTask?.orchestration
  const roles: Record<string, string> = {
    developer: '开发',
    architect: '架构',
    researcher: '调研',
    frontend: '前端',
    backend: '后端',
    integrator: '集成',
    reviewer: '审查',
    tester: '测试',
  }
  const tests = state?.testResult?.cases ?? []
  const review = state?.reviews?.at(-1)
  const resolveTextVerdict = () => {
    return state && !state.project
      ? review?.passed === false && state.status === 'needs_revision'
        ? '审查未通过'
        : review?.passed === true
          ? '独立审查通过'
          : state.acceptance?.some((a) => a.status === 'awaiting_human')
            ? '待人工核对'
            : state.acceptance?.some((a) => a.status === 'received')
              ? '已收到文本'
              : '暂无审查结论'
      : null
  }
  const textVerdict = resolveTextVerdict()
  const { data, error, loading, refresh } = useSharedQuota(task.id, backendOnline)
  const [hubOpen, setHubOpen] = useState(false)

  const nekoVariant = task.nekoModel || 'carbon'
  const resolveNekoName = () => {
    return nekoVariant === 'hydrogen'
      ? '氢猫猫'
      : nekoVariant === 'helium'
        ? '氦猫猫'
        : nekoVariant === 'carbon'
          ? '碳猫猫'
          : '哈基米'
  }
  const nekoName = nekoVariant === 'neon' ? '氖猫猫' : resolveNekoName()
  const gptId = task.gptModel || DEFAULT_GPT_MODEL
  const effortLabel = task.gptReasoningEffort
    ? levels[task.gptReasoningEffort] || task.gptReasoningEffort
    : '高'

  const nekoWorking = task.stage === 'NEKO_WORKING'
  const nekoDone = [
    'WAITING_HANDOFF_APPROVAL',
    'GPT_WORKING',
    'SELECT_LANE',
    'IN_REVIEW',
    'APPROVED',
  ].includes(task.stage)

  const gptRunning =
    task.stage === 'GPT_WORKING' &&
    (Boolean(task.codexRunning) ||
      Boolean(task.team) ||
      Boolean(task.lanes?.some((l) => l.status === 'RUNNING')))
  const gptDone = ['SELECT_LANE', 'IN_REVIEW', 'APPROVED'].includes(task.stage)
  const gptWaiting = !gptRunning && !gptDone

  // 解析猫猫 5h 与周额度
  const nekoQuotas = useMemo(() => {
    return (data?.neko || '').split('\n').flatMap((row) => {
      const [g, p, v] = row.split('\t')
      return g?.startsWith('Gemini') && /^\d+(\.\d+)?%$/.test(v || '')
        ? [{ isWeekly: Boolean(p?.includes('Weekly')), val: parseFloat(v) }]
        : []
    })
  }, [data?.neko])
  const gemini5h = nekoQuotas.find((q) => !q.isWeekly)?.val
  const geminiWeek = nekoQuotas.find((q) => q.isWeekly)?.val

  // 解析 Codex 5h 与周额度
  const codex5hWin = data?.windows?.find((w) => w.minutes !== 10080)
  const codexWeekWin = data?.windows?.find((w) => w.minutes === 10080)
  const codex5h = codex5hWin ? Math.max(0, 100 - codex5hWin.used) : undefined
  const codexWeek = codexWeekWin ? Math.max(0, 100 - codexWeekWin.used) : undefined

  const shortDir = useMemo(() => {
    const parts = task.workspacePath.split(/[\\/]/).filter(Boolean)
    const last = parts.at(-1) || task.workspacePath
    const prev = parts.at(-2)
    return { prefix: prev ? `…\\${prev}\\` : '', name: last }
  }, [task.workspacePath])

  const pending = (key: string) => (!backendOnline ? '离线' : error.includes(key) ? '未同步' : '同步中…')
  const geminiBar = (
    <div className="rail-quota-box">
      <div className="rail-quota-row">
        <span>Gemini 5h</span>
        <span>{gemini5h !== undefined ? fmtPct(gemini5h) : pending('猫猫')}</span>
      </div>
      <div className="neko-bar">
        <i
          style={{
            width: `${gemini5h ?? 0}%`,
            background: gemini5h !== undefined && gemini5h < 15 ? 'var(--bad)' : 'var(--neko-grad)',
          }}
        />
      </div>
      {geminiWeek !== undefined && (
        <div className="rail-quota-row" style={{ color: 'var(--fg-2)', fontSize: 11 }}>
          <span>Gemini 周额度</span>
          <span>{fmtPct(geminiWeek)}</span>
        </div>
      )}
    </div>
  )
  const renderRailQuotaBox = () => {
    return (
      <div className="rail-quota-box">
        <div className="rail-quota-row">
          <span>{codex5h !== undefined ? 'Codex 5h' : 'Codex 周额度'}</span>
          <span>
            {codex5h !== undefined
              ? fmtPct(codex5h)
              : codexWeek !== undefined
                ? fmtPct(codexWeek)
                : pending('Codex')}
          </span>
        </div>
        <div className="neko-bar">
          <i
            style={{
              width: `${codex5h ?? codexWeek ?? 0}%`,
              background: (codex5h ?? codexWeek ?? 100) < 15 ? 'var(--bad)' : 'var(--mint)',
            }}
          />
        </div>
        {codex5h !== undefined && codexWeek !== undefined && (
          <div className="rail-quota-row" style={{ color: 'var(--fg-2)', fontSize: 11 }}>
            <span>Codex 周额度</span>
            <span>{fmtPct(codexWeek)}</span>
          </div>
        )}
      </div>
    )
  }
  const codexBar = renderRailQuotaBox()
  const checkedCount = task.reviewChecklist.filter((c) => c.checked).length

  const renderNekoCard4 = () => {
    return (
      <div className="neko-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 12,
            color: 'var(--fg-1)',
            overflow: 'hidden',
          }}
          title={task.workspacePath}
        >
          <span>📁</span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {shortDir.prefix}
            <b style={{ color: 'var(--fg-0)', fontWeight: 600 }}>{shortDir.name}</b>
          </span>
        </div>

        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="btn-orca"
            style={{ height: 27, padding: '0 10px', fontSize: 11.5, flex: 1 }}
            disabled={!backendOnline}
            onClick={() => void relayApi.openInLocalSystem(backendOnline, task.id, { mode: 'explorer' })}
          >
            <FolderOpen size={12} /> 打开目录
          </button>
          <button
            type="button"
            className="btn-orca"
            style={{ height: 27, padding: '0 10px', fontSize: 11.5, flex: 1 }}
            disabled={!backendOnline}
            onClick={() => void relayApi.openInLocalSystem(backendOnline, task.id, { mode: 'terminal' })}
          >
            <TerminalSquare size={12} /> 终端
          </button>
        </div>

        <div className="rail-divider" />

        <div className="rail-proj-row">
          <span>{textVerdict ? '内容核对' : '验收清单'}</span>
          <span style={{ color: 'var(--fg-2)' }}>
            {textVerdict ?? (
              <>
                {state ? tests.filter((t) => t.status === 'passed').length : checkedCount} /{' '}
                {state ? (state.project?.suite?.cases.length ?? tests.length) : task.reviewChecklist.length}{' '}
                项
              </>
            )}
          </span>
        </div>
        <div className="rail-proj-row">
          <span>{state ? '成员调用' : '🌿 独立工作区'}</span>
          <span style={{ color: 'var(--fg-2)' }}>
            {state ? `${state.invocations.length} 次` : `${task.lanes?.length || 0} 个`}
          </span>
        </div>
        <div className="rail-proj-row">
          <span>📦 交付产物</span>
          <span style={{ color: 'var(--fg-2)' }}>
            {state ? Object.keys(state.documents ?? {}).length : task.artifacts?.length || 0} 个
          </span>
        </div>

        {backendOnline && (
          <>
            <button
              type="button"
              className="btn-orca"
              style={{ height: 27, fontSize: 11.5, justifyContent: 'center' }}
              aria-expanded={hubOpen}
              onClick={() => setHubOpen((v) => !v)}
            >
              🧠 项目记忆与复盘 {hubOpen ? '▾' : '▸'}
            </button>
            {hubOpen && coreTask && <TaskMemory key={task.id} task={coreTask} online={backendOnline} />}
          </>
        )}
      </div>
    )
  }
  const renderNekoCard3 = () => {
    return (
      <>
        <div className="neko-card">
          <div className="rail-actor-head">
            <ChibiAvatar character="neko" nekoVariant={nekoVariant} working={nekoWorking} ring size={48} />
            <div className="rail-actor-meta">
              <div className="rail-actor-name">{nekoName}</div>
              <div className="rail-actor-role">
                {task.needsFrontend ? '架构 · 前端 · 第一棒' : '架构契约 · 第一棒'}
              </div>
            </div>
            {nekoWorking ? (
              <span className="neko-chip c-neko">
                <i className="neko-dot neko-pulse" />
                研发中
              </span>
            ) : nekoDone ? (
              <span className="neko-chip c-ok">已交棒</span>
            ) : (
              <span className="neko-chip c-mute">待命</span>
            )}
          </div>

          {geminiBar}
        </div>

        {/* GPT 姐姐角色状态卡 */}
        <div className="neko-card">
          <div className="rail-actor-head">
            <ChibiAvatar
              character="gpt"
              working={gptRunning}
              ring={!gptWaiting}
              muted={gptWaiting}
              size={48}
            />
            <div className="rail-actor-meta">
              <div className="rail-actor-name">GPT 姐姐</div>
              <div className="rail-actor-role" title={gptId}>
                {gptId.replace(/^gpt-/i, '')} · {effortLabel}
              </div>
            </div>
            {gptRunning ? (
              <span className="neko-chip c-gpt">
                <i className="neko-dot neko-pulse" />
                工作中
              </span>
            ) : gptDone ? (
              <span className="neko-chip c-ok">已完成</span>
            ) : (
              <span className="neko-chip c-mute">待命</span>
            )}
          </div>

          {codexBar}
        </div>
      </>
    )
  }
  return (
    <aside className="neko-rail">
      <div className="rail-heading">
        <div className="neko-sec-label">团队</div>
        <button
          type="button"
          className="neko-quota-strip-btn"
          disabled={!backendOnline || loading}
          onClick={() => refresh(false)}
        >
          {loading ? '同步中…' : '刷新额度'}
        </button>
      </div>
      {error && (
        <small className="quota-warning" aria-live="polite" aria-atomic="true">
          {error}
        </small>
      )}

      {state
        ? agentNames(state).map((id) => {
            const calls = state.invocations.filter((c) => c.agentId === id)
            const nodes =
              state.plan?.nodes.filter(
                (n) => (state.handoffs?.[n.id]?.to ?? state.assignments?.[n.id] ?? n.selection?.pinned) === id
              ) ?? []
            const duties = [
              ...new Set(
                [
                  calls.some((c) => c.kind === 'planner' || c.kind === 'plan_repair') ? '规划' : '',
                  ...nodes.map((n) =>
                    n.role === 'reviewer' || n.id === 'review' ? '独立审查' : (roles[n.duty ?? ''] ?? '执行')
                  ),
                  state.planning?.visualAgent === id ? '视觉验收' : '',
                ].filter(Boolean)
              ),
            ]
            const last = calls.at(-1)
            const running = calls.some((c) => c.status === 'running')
            const returned =
              state.status === 'needs_revision' &&
              review?.passed === false &&
              calls.some((c) => c.id === review.invocationId)
            const resolveStatus = () => {
              return returned
                ? '审查未通过'
                : nodes.some((n) => state.nodeStates[n.id]?.status === 'pending')
                  ? '待执行'
                  : last?.status === 'succeeded' && !last.validationError
                    ? '已完成'
                    : last?.validationError
                      ? '待修正'
                      : last
                        ? coreLabel(last.status)
                        : '待命'
            }
            const status = running ? '执行中' : resolveStatus()
            const renderNekoCard2 = () => {
              const renderRailQuotaBox2 = () => {
                return id === 'dsh' ? (
                  <div className="rail-quota-box">
                    <div className="rail-quota-row">
                      <span>百炼券余额</span>
                      <strong style={{ color: 'var(--gold)' }}>
                        {typeof data?.money?.coupons === 'number'
                          ? `¥ ${data.money.coupons.toFixed(2)}`
                          : pending('百炼')}
                      </strong>
                    </div>
                  </div>
                ) : (
                  <small>
                    {last?.quota?.remaining != null
                      ? `调用时剩余 ${fmtPct(last.quota.remaining)}`
                      : '未提供额度'}
                  </small>
                )
              }
              return (
                <div className="neko-card" key={id}>
                  <div className="rail-actor-head">
                    <SpeakerAvatar speaker={id} size={46} working={running} />
                    <div className="rail-actor-meta">
                      <div className="rail-actor-name">{nameOf(id)}</div>
                      <div className="rail-actor-role" title={last?.modelId}>
                        {duties.join(' · ') || '候选成员'}
                      </div>
                    </div>
                    <span
                      className={`neko-chip ${running ? 'c-gpt' : status === '已完成' ? 'c-ok' : 'c-mute'}`}
                    >
                      {status}
                    </span>
                  </div>
                  {id === 'codex'
                    ? codexBar
                    : id.startsWith('neko:gemini')
                      ? geminiBar
                      : renderRailQuotaBox2()}
                </div>
              )
            }
            return renderNekoCard2()
          })
        : !task.team && !(task.topology === 'fanout' && task.lanes?.length)
          ? renderNekoCard3()
          : taskMembers(task).map((member) => {
              const team = task.team
              const kind = resolveSpeakerVisual(member).kind
              const resolveActive = () => {
                return team && !team.paused && task.stage === 'GPT_WORKING'
                  ? team.phase === 'review'
                    ? team.reviewer
                    : team.phase === 'build'
                      ? team.worker
                      : ['plan', 'resolve'].includes(team.phase)
                        ? team.planner
                        : undefined
                  : undefined
              }
              const active = resolveActive()
              const working = team
                ? member === active
                : task.lanes?.some((lane) => lane.model === member && lane.status === 'RUNNING')
              const resolveRoles = () => {
                return !team
                  ? '赛马'
                  : [
                      team.planner === member && '拆解',
                      team.worker === member && '实现',
                      team.reviewer === member && '审查',
                    ]
                      .filter(Boolean)
                      .join(' · ')
              }
              const roles = resolveRoles()
              const title = friendlyModelName(member)
              const renderNekoCard = () => {
                return (
                  <div key={member} className="neko-card">
                    <div className="rail-actor-head">
                      <SpeakerAvatar
                        speaker={member}
                        fallbackVariant={nekoVariant}
                        working={working}
                        size={48}
                      />
                      <div className="rail-actor-meta">
                        <div className="rail-actor-name" title={title}>
                          {title.split(' · ')[0]}
                        </div>
                        <div className="rail-actor-role" title={member}>
                          {title.split(' · ').slice(1).join(' · ') || member}
                        </div>
                      </div>
                      <span className="neko-chip c-lav">{team?.solo ? '单 AI' : roles || '成员'}</span>
                    </div>
                    {kind === 'neko' ? geminiBar : kind === 'gpt' ? codexBar : null}
                    {member === 'dsh' && typeof data?.money?.coupons === 'number' && (
                      <div className="rail-quota-box">
                        <div className="rail-quota-row">
                          <span>百炼券余额</span>
                          <strong style={{ color: 'var(--gold)' }}>¥ {data.money.coupons.toFixed(2)}</strong>
                        </div>
                      </div>
                    )}
                  </div>
                )
              }
              return renderNekoCard()
            })}

      <div className="neko-sec-label" style={{ marginTop: 4 }}>
        项目
      </div>
      {renderNekoCard4()}
    </aside>
  )
}

export const EventDrawer: React.FC<{
  events: RelayTask['timeline']
  backendOnline: boolean
}> = ({ events, backendOnline }) => {
  const [open, setOpen] = useState(false)

  // 相邻重复事件合并计数（例如连续切换模型/模式显示 ×2, ×3）
  const collapsedEvents = useMemo(() => {
    const rev = [...events].reverse()
    const out: Array<{
      id: string
      timestamp: string
      actor: RelayTask['timeline'][number]['actor']
      title: string
      detail?: string
      repeat: number
    }> = []
    for (const ev of rev) {
      const prev = out.at(-1)
      if (prev && prev.actor === ev.actor && prev.title === ev.title && prev.detail === ev.detail) {
        prev.repeat += 1
      } else {
        out.push({ ...ev, repeat: 1 })
      }
    }
    return out
  }, [events])

  const latest = collapsedEvents[0]
  const fmtTime = (iso: string, sec = true) =>
    new Date(iso).toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      ...(sec ? { second: '2-digit' } : {}),
    })

  return (
    <div className="neko-drawer" style={{ height: open ? 214 : 38 }}>
      <button
        type="button"
        className="neko-drawer-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <strong style={{ color: 'var(--fg-0)', fontWeight: 600 }}>事件记录</strong>
        <span className="neko-chip c-mute">{events.length}</span>
        {latest && (
          <span className="neko-drawer-latest">
            最近 · {fmtTime(latest.timestamp, false)} {latest.title}
            {latest.detail ? ` (${latest.detail.slice(0, 48)})` : ''}
          </span>
        )}
        {!backendOnline && <span className="neko-chip c-gold">离线沙盒</span>}
        <span style={{ marginLeft: 'auto', color: 'var(--fg-2)', flex: 'none' }}>
          {open ? '▾ 收起' : '▴ 展开'}
        </span>
      </button>

      {open && (
        <div className="neko-drawer-list">
          {collapsedEvents.map((ev) => (
            <div key={ev.id} className="neko-ev-row">
              <time>{fmtTime(ev.timestamp, true)}</time>
              <SpeakerAvatar speaker={ev.actor} ring={false} interactive={false} size={18} />
              <span className="neko-ev-text" title={ev.detail || ev.title}>
                <b style={{ color: 'var(--fg-0)', fontWeight: 500 }}>{ev.title}</b>
                {ev.detail ? ` · ${ev.detail}` : ''}
              </span>
              <span>{ev.repeat > 1 && <span className="neko-chip c-mute">×{ev.repeat}</span>}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
