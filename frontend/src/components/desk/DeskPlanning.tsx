import { TaskSection } from '../TaskSections'
import { TaskMemory } from '../ProjectMemory'
import { dutyLabel } from '../TeamSetup'
import { lazy, Suspense } from 'react'
import { reasons, nameOf, coreLabel as label, type Task } from '../../services/core'
import { SpeakerAvatar } from '../NekoIcons'

import type { DeskModel } from './useDesk'

const AdaptivePanel = lazy(() => import('../AdaptivePanel'))
function HandoffNote({ item }: { item: NonNullable<Task['orchestration']['handoffs']>[string] }) {
  const reason =
    (
      {
        CHATGPT_LOGIN_REQUIRED: '订阅需要登录',
        NEKO_LOGIN_REQUIRED: '猫猫需要登录',
        QUOTA_EXHAUSTED: '订阅额度已用完',
        CODEX_NOT_READY: '连接未建立',
        PINNED_MEMBER_UNAVAILABLE: '成员暂不可用',
      } as Record<string, string>
    )[item.reason] ?? (reasons[item.reason] ?? item.reason).replace(/。$/, '')
  return (
    <small className="core-handoff">
      {nameOf(item.from)} · {reason}，由 {nameOf(item.to)} 接手
    </small>
  )
}
export function DeskPlanning({ model }: { model: DeskModel }) {
  const {
    online,
    current,
    state,
    status,
    pending,
    nodes,
    assigned,
    queue,
    project,
    needsRevision,
    planner,
    automatic,
  } = model
  if (!current || !state) return null
  const renderMemberPlan = () => {
    if (!state || !current) return null
    const fallbackRole = (index: number) => (index ? '独立审查' : '执行成员')
    return (
      <div tabIndex={-1} data-step="plan">
        <TaskSection task={current} part="Plan">
          <div className={project || automatic ? 'core-steps' : 'core-members'}>
            {nodes.map((n, i) => {
              const role = project || automatic ? n.goal : fallbackRole(i)
              return (
                <div className="core-member" key={n.id}>
                  <SpeakerAvatar
                    speaker={assigned[i]}
                    interactive={false}
                    size={36}
                    working={state.nodeStates[n.id]?.status === 'running'}
                  />
                  <span>
                    <small>
                      {n.slot && `步骤 ${i + 1} · `}
                      {role}
                    </small>
                    <strong>
                      {nameOf(assigned[i])}
                      {n.duty && ` · ${dutyLabel(n.duty)}`}
                    </strong>
                    {n.duty && state.outputs?.[n.id]?.text && (
                      <details className="nt-context">
                        <summary>查看步骤产出</summary>
                        <pre>{state.outputs[n.id].text}</pre>
                      </details>
                    )}
                    {state.handoffs?.[n.id] && <HandoffNote item={state.handoffs[n.id]} />}
                    {automatic && (
                      <small className="core-selection">
                        {(
                          state.handoffs?.[n.id]?.reasons ??
                          state.decisions?.filter((d) => d.kind === 'selection' && d.nodeId === n.id).at(-1)
                            ?.reasons
                        )?.join(' · ')}
                      </small>
                    )}
                    {status === 'awaiting_approval' && state.standby?.[n.id] && (
                      <small>可接手 · {state.standby[n.id].map(nameOf).join('、')}</small>
                    )}
                    {automatic && !!n.dependsOn.length && (
                      <small>
                        依赖步骤{' '}
                        {n.dependsOn.map((dep) => nodes.findIndex((a) => a.id === dep) + 1).join('、')}
                      </small>
                    )}
                    {project && !!n.writeScope.length && <small>{n.writeScope.join(' · ')}</small>}
                  </span>
                  <small>
                    {needsRevision &&
                    (n.id === 'review' || n.role === 'reviewer') &&
                    state.reviews?.at(-1)?.passed === false
                      ? '已审查 · 未通过'
                      : queue?.waiting.includes(n) && pending
                        ? '等待前置结果'
                        : queue?.queued.includes(n) && pending
                          ? '等待并发空位'
                          : label(state.nodeStates[n.id]?.status)}
                  </small>
                </div>
              )
            })}
          </div>
        </TaskSection>
      </div>
    )
  }
  const renderPlanOverview = () => {
    if (!state || !automatic) return null
    return (
      <section className="core-plan-intro">
        <h3>智能编排{planner && <small>{nameOf(planner.agentId)} 规划</small>}</h3>
        {status === 'planning' && (
          <p aria-live="polite" aria-atomic="true">
            {automatic.repair ? '正在修正计划…' : planner ? '正在分析需求与分工…' : '正在核对可用成员和额度…'}
          </p>
        )}
        {automatic.checks
          ?.filter((a) => !a.ok || a.recheck)
          .map((a) => (
            <p key={a.agentId}>
              {nameOf(a.agentId)} ·{' '}
              {a.ok
                ? '额度复查通过'
                : (a.recheck ? '复查仍未通过 · ' : '') + (reasons[a.reason ?? ''] ?? a.reason)}
            </p>
          ))}
        {state.handoffs?.planning && <HandoffNote item={state.handoffs.planning} />}
        {automatic.team && (
          <p>
            {automatic.team.mode === 'fixed'
              ? '指定成员'
              : automatic.team.mode === 'count'
                ? '指定人数'
                : '自动安排'}{' '}
            · {state.plan ? new Set(nodes.map((n) => n.slot ?? n.id)).size : `最多 ${automatic.team.size}`} 人
            · 同时执行 {automatic.team.parallelism} 人
            {automatic.team.alternates.length > 0 &&
              ` · 候补 ${automatic.team.alternates.map(nameOf).join('、')}`}
          </p>
        )}
        {state.context && (
          <details className="nt-context">
            <summary>
              项目上下文 · {state.context.refs.length} 份代码引用 · {state.context.attachments.length} 张图片
              · {state.context.receipts.length} 份资料
            </summary>
            {state.context.refs.map((r) => (
              <details key={r.file}>
                <summary>
                  {r.file} · {r.full ? '全文' : `L${r.line}`}
                </summary>
                <pre>{r.text}</pre>
              </details>
            ))}
            {state.context.library && <pre>{state.context.library}</pre>}
          </details>
        )}
        {automatic.why && <p>{automatic.why}</p>}
        {automatic.repair && status !== 'planning' && <small>规划经过一次修正</small>}
      </section>
    )
  }
  return (
    <>
      <h2>任务需求</h2>
      <div className="core-request">{current.command}</div>
      <TaskMemory key={current.id} task={current} online={online} />
      {['completed', 'failed', 'needs_revision', 'blocked', 'cancelled'].includes(status) &&
        !!state.plan &&
        !!state.invocations.length && (
          <Suspense fallback={null}>
            <AdaptivePanel task={current} costs />
          </Suspense>
        )}
      {current.writebackIssue && (
        <div className="core-file-ops" role="alert">
          <strong>写回未完成，已暂停操作</strong>
          <p>{current.writebackIssue}</p>
          <p>请先备份外部改动，核对中断时的文件。恢复一致后重新打开 Neko，原授权和检查点会保留。</p>
        </div>
      )}
      {state.decisions?.some((d) => d.kind === 'writebackRecovery') && (
        <p aria-live="polite" aria-atomic="true">
          已自动恢复中断的写回，沿用原验收版本，未重复调用成员。
        </p>
      )}
      {current.workspaceError && <p role="alert">无法核对项目文件。{current.workspaceError}</p>}

      {automatic && renderPlanOverview()}
      {automatic && state.plan && (
        <Suspense fallback={null}>
          <AdaptivePanel task={current} />
        </Suspense>
      )}
      {renderMemberPlan()}
    </>
  )
}
