import { strategies } from '../../services/core'
import { SpeakerAvatar } from '../NekoIcons'
import type { TaskPlan } from './useTaskPlan'
export function BudgetSummary({ plan, maxCalls }: { plan: TaskPlan; maxCalls: number }) {
  const {
    smart,
    preference,
    project,
    strategy,
    engineering,
    runtime,
    python,
    pytest,
    projectTests,
    projectName,
    dual,
  } = plan.projectPlan
  const { cost, team, costLabel, chosen } = plan.membership
  const count = team.settings.size
  const resolveGroup = () =>
    team.settings.mode === 'auto'
      ? '自动选人'
      : team.settings.mode === 'count'
        ? `指定 ${count} 人`
        : `已选 ${count} 人`
  const group = resolveGroup()
  const pref = (
    { balanced: '均衡', quality: '质量优先', economy: '节省费用', speed: '速度优先' } as Record<
      string,
      string
    >
  )[preference]
  const resolveSummary2 = () => (project ? strategies[strategy][0] : dual ? '独立审查' : '文本交付')
  const resolveSummary = () =>
    engineering
      ? projectTests
        ? ` · ${projectName}`
        : pytest
          ? ' · pytest 工程验收'
          : python
            ? ' · Python 函数验收'
            : runtime.live
              ? ' · 真实项目验收'
              : ' · 自主工程'
      : ''
  return (
    <span className="ns-summary">
      <span className="avatar-stack">
        {chosen.slice(0, 4).map((a) => (
          <SpeakerAvatar key={a.agentId} speaker={a.agentId} size={25} interactive={false} />
        ))}
      </span>
      <span>
        {smart ? `${group} · ${pref}${resolveSummary()}` : resolveSummary2()}· 最多 {maxCalls} 次
        {costLabel && ` · ${costLabel} ¥${cost}`}
      </span>
    </span>
  )
}
