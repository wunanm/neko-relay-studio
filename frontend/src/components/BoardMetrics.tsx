import { useRef } from 'react'
import './BoardMetrics.css'

export function MetricBar({
  value,
  total,
  tone,
}: {
  value: number
  total: number
  tone?: 'alert' | 'attention' | 'neutral'
}) {
  const ratio = total > 0 ? Math.max(0, Math.min(1, value / total)) : 0
  return (
    <span className="board-meter" data-tone={tone} aria-hidden="true">
      <span style={{ width: `${ratio * 100}%` }} />
    </span>
  )
}

export function ConnectionCount({ total, verified }: { total: number; verified: number }) {
  return (
    <small>
      已启用 {total} 个连接 · 已验证 {verified} 个
      <MetricBar value={verified} total={total} />
    </small>
  )
}

export function RecordFilter({
  name,
  value,
  options,
  onChange,
}: {
  name: string
  value: string
  options: [string, string, number][]
  onChange: (key: string) => void
}) {
  const select = useRef<HTMLSelectElement>(null)
  const count = (key: string) => options.find(([id]) => id === key)?.[2] ?? 0
  return (
    <div className="board-filter">
      <label>
        {name}
        <select
          ref={select}
          aria-label={name}
          value={value}
          onChange={(e) => onChange(e.currentTarget.value)}
        >
          {options.map(([id, label, n]) => (
            <option key={id} value={id}>
              {label} · {n}
            </option>
          ))}
        </select>
      </label>
      {value !== 'all' && (
        <>
          <span role="status">
            显示 {count(value)} / {count('all')}
          </span>
          <button
            type="button"
            className="btn-orca"
            onClick={() => {
              onChange('all')
              select.current?.focus()
            }}
          >
            清除筛选
          </button>
        </>
      )}
    </div>
  )
}

export type Counts = { total: number; running: number; waiting: number; failed: number; updated: string }
export function TaskOverview({ summary }: { summary: Counts }) {
  const { total, running, waiting, failed, updated } = summary
  const other = total - running - waiting - failed
  const rows = [
    ['执行中', running, undefined],
    ['待处理', waiting, 'attention'],
    ['失败', failed, 'alert'],
    ['其他', other, 'neutral'],
  ] as const
  return (
    <section className="board-overview" aria-label="本机任务概览">
      <div className="ext-line">
        <strong>所有项目 · 共 {total} 个任务</strong>
        <small>{updated} 更新</small>
      </div>
      <dl aria-label="任务统计" aria-live="polite">
        {rows.map(([label, n, tone]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              {n}
              <MetricBar value={n} total={total} tone={tone} />
            </dd>
          </div>
        ))}
      </dl>
      {other > 0 && <p>其他包含已完成、取消、拒绝及旧版新建、已批准的任务。</p>}
      {!total && <p role="status">暂无任务记录。创建任务后可在这里刷新统计。</p>}
    </section>
  )
}
