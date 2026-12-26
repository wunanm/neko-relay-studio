import { StepProgress, ApprovalCard } from '../shared/TaskCards'
import { ensureValue } from '../viewValues'
import { createContext, useContext, type ReactNode } from 'react'
import { CheckCircle2, ClipboardCheck, ListChecks } from 'lucide-react'
import { nameOf, strategyName, type Task } from '../services/core'

type Part = 'Plan' | 'Approval' | 'Report'
type Context = { task: Task; children: ReactNode }
const Current = createContext<Context | null>(null)
const useSection = () => ensureValue(useContext(Current), 'Current')

function Plan() {
  const { task, children } = useSection(),
    s = task.orchestration
  const nodes = s.plan?.nodes ?? []
  const done = nodes.filter((n) => s.nodeStates[n.id]?.status === 'succeeded').length
  const running = nodes.filter((n) => s.nodeStates[n.id]?.status === 'running')
  const label = (id: string) =>
    nameOf(s.handoffs?.[id]?.to ?? s.assignments?.[id] ?? s.selection?.candidates?.[0] ?? '')
  return (
    <section className="ns-plan" aria-label="协作计划">
      {s.plan && (
        <>
          <h3>
            <ListChecks size={16} />
            {s.project || s.planning ? strategyName(s.plan.strategy) : '执行计划'}
            <small>
              v{s.planVersion} · 最多 {s.policy.budgets.maxCalls} 次调用
            </small>
          </h3>
          {nodes.length > 0 && (
            <div className="ns-meter">
              <StepProgress done={done} total={nodes.length}>
                {nodes.map((n, i) => (
                  <span key={n.id} data-state={s.nodeStates[n.id]?.status} title={`${i + 1} · ${n.goal}`} />
                ))}
              </StepProgress>
              <span>
                {running.length ? `${running.map((n) => label(n.id)).join('、')} 执行中 · ` : ''}
                {done} / {nodes.length} 步
              </span>
            </div>
          )}
        </>
      )}
      {children}
    </section>
  )
}

function Approval() {
  const { task, children } = useSection(),
    s = task.orchestration
  const plan = s.status === 'awaiting_approval'
  const files = s.project?.files ?? []
  const effect = !s.project
    ? plan
      ? '仅执行文本任务'
      : '确认文本交付'
    : !plan
      ? '确认后写入项目'
      : s.project.live
        ? '运行项目脚本，写入前再次确认'
        : s.policy.automation?.autoDeliver
          ? '验收通过后自动写入'
          : '写入前再次确认'
  return (
    <ApprovalCard
      plan={plan}
      version={s.planVersion}
      icon={<ClipboardCheck size={16} />}
      effect={
        <>
          {effect}
          {!!files.length && ` · ${files.length} 个文件`}
          {s.memory && ` · ${s.memory.notes.length} 条约定`}
        </>
      }
    >
      {children}
    </ApprovalCard>
  )
}

function Report() {
  const { task, children } = useSection(),
    s = task.orchestration
  const current = s.evidence.filter((e) => e.validity === 'valid')
  const received = s.acceptance?.some((a) => a.status === 'received')
  const manual = s.acceptance?.some((a) => a.status === 'awaiting_human')
  const passed = current.filter((e) => e.status === 'passed').length
  const shots = current.flatMap((e) => e.screenshots ?? []).length
  return (
    <section className="ns-report" aria-label="验收报告">
      {!!current.length && (
        <div className="ns-results">
          <strong>{!manual && passed === current.length && <CheckCircle2 size={15} />}验收报告</strong>
          <span>
            {received
              ? '已交付文本 · 未人工采纳'
              : manual
                ? s.status === 'completed'
                  ? '已人工采用 · 内容未经自动验证'
                  : s.status === 'rejected'
                    ? '未采纳'
                    : '已收到回复 · 内容待核对'
                : `检查通过 ${passed} / ${current.length}`}
          </span>
          {!!shots && <span>{shots} 张截图</span>}
          {!!s.repairs?.length && <span>返工 {s.repairs.length} 轮</span>}
        </div>
      )}
      {children}
    </section>
  )
}

// Only registered views receive interaction handlers. Task text stays plain data in React.
export function TaskSection({ task, part, children }: Context & { part: Part }) {
  if (
    part === 'Approval' &&
    !['awaiting_merge_approval', 'awaiting_approval'].includes(task.orchestration.status)
  )
    return <>{children}</>
  return (
    <Current.Provider value={{ task, children }}>
      {part === 'Plan' ? <Plan /> : part === 'Report' ? <Report /> : <Approval />}
    </Current.Provider>
  )
}

export function TaskLinks({ task }: { task: Task }) {
  const s = task.orchestration
  if (!s.plan) return null
  const links = [
    ['plan', '分工'],
    ...(s.project || s.evidence.length ? [['report', '验收']] : []),
    ...(['completed', 'failed', 'cancelled', 'rejected'].includes(s.status)
      ? []
      : [
          [
            'actions',
            s.status === 'awaiting_approval'
              ? '审批'
              : s.status === 'awaiting_merge_approval'
                ? '交付'
                : '操作',
          ],
        ]),
  ]
  return (
    <nav className="ns-links" aria-label="进度跳转">
      {links.map(([key, label]) => (
        <button
          key={key}
          type="button"
          onClick={(e) => {
            const el = e.currentTarget
              .closest('.core-content')
              ?.querySelector<HTMLElement>(`[data-step="${key}"]`)
            el?.focus({ preventScroll: true })
            el?.scrollIntoView({ block: 'start', behavior: 'instant' })
          }}
        >
          {label}
        </button>
      ))}
    </nav>
  )
}
