import { nameOf } from '../../services/core'
import type { TaskPlan } from './useTaskPlan'
export function SubtaskPermissions({ plan }: { plan: TaskPlan }) {
  const {
    peers,
    choosePeers,
    peerCap,
    setPeerCap,
    fileDrafts,
    permitFiles,
    peerChoices,
    draftsAvailable,
    permittedPeers,
    subtasks,
  } = plan.membership
  return (
    <details className="core-smart-scope" aria-label="子任务授权">
      <summary>Codex 子任务 · {subtasks ? `已选 ${permittedPeers.length} 位` : '关闭'}</summary>
      <small>
        仅 Codex 执行时可征求下列成员的文本建议。审批后共享任务预算和截止时间，凭证最多生效 15
        分钟。子任务不能执行命令、写入文件或再次派生。独立审查者不能参与。
      </small>
      {peerChoices.map((a) => (
        <label key={a.agentId}>
          <input
            type="checkbox"
            data-peer={a.agentId}
            checked={permittedPeers.includes(a.agentId)}
            disabled={permittedPeers.length >= 8 && !peers.includes(a.agentId)}
            onChange={(event) =>
              choosePeers(
                event.currentTarget.checked
                  ? [...permittedPeers, a.agentId]
                  : permittedPeers.filter((id) => id !== a.agentId)
              )
            }
          />
          {nameOf(a.agentId)} · {a.modelId}
        </label>
      ))}
      {subtasks && draftsAvailable && (
        <label>
          <input
            type="checkbox"
            aria-label="允许单文件提案"
            checked={fileDrafts}
            onChange={(e) => permitFiles(e.currentTarget.checked)}
          />
          允许单文件提案 · 每次可向所选成员发送父步骤职责内的一个业务源文件（最多 6
          KiB）。仅在隔离副本中生成建议，采纳后需重新验收并手动交付。
        </label>
      )}
      {subtasks && (
        <label>
          子任务上限
          <select className="orca-input" value={peerCap} onChange={(e) => setPeerCap(Number(e.target.value))}>
            {Array.from({ length: 8 }, (_, number) => number).map((i) => (
              <option key={i} value={i + 1}>
                {i + 1} 次
              </option>
            ))}
          </select>
          最多并行 {subtasks.parallel} 个
        </label>
      )}
    </details>
  )
}
