import type { TaskPlan } from './useTaskPlan'
export function TaskOptions({ plan }: { plan: TaskPlan }) {
  const { project, strategy, first, setFirst, dual } = plan.projectPlan
  const { rework, setRework, cost, setCost, costLabel } = plan.membership
  return (
    <div className="core-options">
      {project && strategy === 'race' && (
        <label className="core-option">
          <input type="checkbox" checked={first} onChange={(e) => setFirst(e.target.checked)} />
          首个通过文件检查的方案胜出，停止另一位
        </label>
      )}
      {!project && dual && (
        <label className="core-option">
          <input type="checkbox" checked={rework} onChange={(e) => setRework(e.target.checked)} />
          审查未通过时，允许修改并复审一次
        </label>
      )}
      {costLabel && (
        <label className="core-option">
          {costLabel}任务预算（元）
          <input
            aria-label={`${costLabel}任务预算`}
            type="number"
            required
            min="0.000001"
            step="any"
            value={cost}
            onChange={(e) => setCost(e.target.value)}
          />
        </label>
      )}
    </div>
  )
}
