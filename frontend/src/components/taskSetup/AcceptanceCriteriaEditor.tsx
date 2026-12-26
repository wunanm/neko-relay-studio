import type { TaskPlan } from './useTaskPlan'
export function AcceptanceCriteriaEditor({ plan }: { plan: TaskPlan }) {
  const { acceptance, setAcceptance, native, automation } = plan.projectPlan
  return (
    <div className="core-automation">
      <fieldset className="core-goals" aria-label="验收方式">
        <small>验收方式</small>
        {Object.entries({ manual: '手动验收', repair: '自动返工', deliver: '自动交付' }).map(
          ([id, label]) => (
            <button
              type="button"
              key={id}
              disabled={native && id === 'deliver'}
              aria-pressed={acceptance === id}
              onClick={() => setAcceptance(id)}
            >
              {label}
            </button>
          )
        )}
      </fieldset>
      <small>
        {automation ? (
          <>
            确认计划后，在临时目录运行所选测试与候选代码。失败摘要会发给修复成员，通用返工最多{' '}
            {automation.maxReworks} 轮。
            {automation.visualReserve && '另留两轮处理实测布局或视觉问题，仍受总预算约束。'}
            {automation.autoDeliver ? '通过后自动写入计划内文件。' : '通过后由你确认写入。'}
          </>
        ) : (
          '先检查候选代码，再手动运行测试和确认写入。'
        )}
      </small>
    </div>
  )
}
