import { useCallback } from 'react'
import { useOnChange } from '../useOnChange'
import { keyedRows } from '../viewValues'
import { TaskCosts } from './TaskCosts'
import { DailyLimits } from './DailyLimits'
import { useState } from 'react'
import { BarChart3, RefreshCw } from 'lucide-react'
import {
  core,
  strategyName,
  type ComparisonReport,
  type OutcomeMetric,
  type RunOrigin,
  type Task,
} from '../services/core'
import './OutcomePanel.css'

export const sourceLabels: Record<RunOrigin, string> = {
  measured: '实测',
  simulation: '模拟',
  legacy: '来源未标记',
  mixed: '混合来源',
}
const checks: Record<string, string> = {
  live: '真实项目验收',
  browser: '页面验收',
  node: 'Node 测试',
  review: '独立审查',
  files: '文件交付',
  text: '文本交付',
  functions: 'Python 函数',
  pytest: 'pytest',
  go: 'Go 测试',
  rust: 'Cargo 测试',
  mixed: '联合验收',
}
const paths = { native: '原生工作区', snapshot: '快照', text: '文本', unstarted: '未进入工作区' }
const modes: Record<string, string> = {
  auto: '自动',
  count: '指定人数',
  fixed: '指定成员',
  smart: '智能',
  custom: '手动',
  single: '单人',
}
const prefs: Record<string, string> = {
  balanced: '均衡',
  quality: '质量',
  economy: '节省费用',
  speed: '速度',
}
const fields: Record<OutcomeMetric, string> = {
  reworks: '返工轮数',
  elapsedMs: '总用时',
  approvals: '审批操作',
  adjustments: '其他干预',
  tokens: 'Token 用量',
  billedMicros: '按量实扣',
  savedBytes: '本地去重',
}
const number = (value: number) => value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
const size = (n: number) => (n < 1024 ? `${number(n)} B` : `${number(n / 1024)} KiB`)
function metric(k: OutcomeMetric, v: number | null) {
  if (v == null) return '—'
  if (k === 'elapsedMs')
    return v < 1000 ? `${number(v)} ms` : v < 60000 ? `${number(v / 1000)} 秒` : `${number(v / 60000)} 分`
  if (k === 'billedMicros') return `¥${Number((v / 1e6).toFixed(7))}`
  if (k === 'savedBytes') return size(v)
  return number(v)
}

function Results({ report, label }: { report: ComparisonReport; label: (id: string) => string }) {
  const [selected, select] = useState(-1)
  const c = report.current
  if (!c) return <small>没有可对照的已执行调用。</small>
  const { groups, baseline } = report
  const peer = groups[selected] ?? baseline
  const route = (r: Pick<typeof c, 'execution' | 'mode' | 'strategy' | 'members' | 'preference'>) =>
    [
      paths[r.execution],
      modes[r.mode] ?? r.mode,
      strategyName(r.strategy),
      `${r.members} 人`,
      prefs[r.preference] ?? r.preference,
    ].join(' · ')
  const empty = !c.eligible
    ? '任务已取消或受阻。已发生的调用仍会显示，本次不计入对照组。'
    : !report.enabled
      ? '已暂停学习，本次仅展示任务自身记录。'
      : ['mixed', 'legacy'].includes(c.origin)
        ? '来源无法单独核实，本次不参与对照或调度评分。'
        : '还没有其他同类任务。积累后可按分工和偏好对照。'
  return (
    <div className="no-body">
      <div className="no-caption">
        <b>
          {label(c.type)} · {label(c.level)} · {checks[c.check]}
        </b>
        <span>{route(c)}</span>
      </div>
      {baseline.count > 0 ? (
        <fieldset className="no-filters" aria-label="选择对照组">
          <button type="button" aria-pressed={selected === -1} onClick={() => select(-1)}>
            同类全部 · {baseline.count}
          </button>
          {keyedRows(groups).map(({ item: row, rowKey }, i) => (
            <button key={rowKey} type="button" aria-pressed={selected === i} onClick={() => select(i)}>
              {route(row)}（{row.count}）
            </button>
          ))}
        </fieldset>
      ) : (
        <small>{empty}</small>
      )}
      <table>
        <thead>
          <tr>
            <th>指标</th>
            <th>本次</th>
            <th>对照组</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">首次通过</th>
            <td>{c.first === null ? '未判定' : c.first ? '通过' : '未通过'}</td>
            <td>
              {peer.verified ? (
                <>
                  {number((peer.passed / peer.verified) * 100)}%{' '}
                  <small>
                    {peer.passed}/{peer.verified}
                  </small>
                </>
              ) : (
                '—'
              )}
            </td>
          </tr>
          {(Object.keys(fields) as OutcomeMetric[]).map((k) => (
            <tr key={k}>
              <th scope="row">{fields[k]}</th>
              <td>{metric(k, c[k])}</td>
              <td>
                {metric(k, peer[k].value)}
                {peer[k].n > 0 && <small>（{peer[k].n} 项）</small>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <small>
        用量回执 {c.measured}/{c.calls} · {c.paid ? `实扣账单 ${c.billed}/${c.paid} 次` : '没有单次实扣账单'}
        {c.promptBytes != null && ` · 请求正文 ${size(c.promptBytes)}`}
      </small>
      <small>
        供应商缓存
        {c.cacheInput && c.cached != null
          ? '命中 ' +
            number((100 * c.cached) / c.cacheInput) +
            '%（' +
            number(c.cached) +
            ' / ' +
            number(c.cacheInput) +
            ' 输入 Token，覆盖 ' +
            c.cacheCalls +
            '/' +
            c.calls +
            ' 次）'
          : '未报告'}
      </small>
      <details className="no-notes">
        <summary>对照范围与计量方式</summary>
        <p>
          同来源、任务类型、难度和验收方式，排除本次、取消与中断任务。首次通过率只统计能判断的任务，其余指标取有记录任务的中位数。条件相近仍可能有工作量差异。
        </p>
        <p>
          用时包含等待确认。审批单列，其他干预包括选稿、手动复测、暂停、恢复、核账、改计划和补充需求。只统计工作台记录的操作。缺失用量或单次账单显示为
          —。本地去重按 UTF-8 字节计，不折算为缓存命中、Token 或金额。
        </p>
      </details>
    </div>
  )
}
export function OutcomePanel({ task, label }: { task: Task; label: (id: string) => string }) {
  const [expanded, setExpanded] = useState(false)
  const [view, setView] = useState<{ report?: ComparisonReport; error?: string }>({})
  const [version, reload] = useState(0)
  const { id, updatedAt, orchestration: s } = task
  useOnChange(
    [updatedAt, version],
    useCallback(() => {
      if (!expanded) return
      let live = true
      setView({})
      core
        .compare(id)
        .then((report) => {
          if (live) setView({ report })
        })
        .catch((error) => {
          if (live) setView({ error: error.message })
        })
      return () => {
        live = false
      }
    }, [expanded, id])
  )
  const origins = new Set(
    s.invocations
      .filter((c) => c.startedAt && c.providerCallState !== 'definitely_not_executed')
      .map((c) => c.origin ?? 'legacy')
  )
  const source = origins.size > 1 ? 'mixed' : ([...origins][0] ?? 'legacy')
  const summary = view.report?.current
  return (
    <details className="no-panel" onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary>
        <BarChart3 size={16} />
        分工与成本
        <span data-origin={source}>{sourceLabels[source]}</span>
        <small>{summary?.tokens != null ? `${number(summary.tokens)} Token` : '同类任务对照'}</small>
      </summary>
      {expanded && (
        <>
          <TaskCosts task={task} />
          <DailyLimits />
        </>
      )}
      {expanded &&
        (view.report ? (
          <Results report={view.report} label={label} />
        ) : view.error ? (
          <button type="button" onClick={() => reload((v) => v + 1)}>
            <RefreshCw size={14} />
            {view.error} · 重试
          </button>
        ) : (
          <small aria-live="polite" aria-atomic="true">
            读取任务记录…
          </small>
        ))}
    </details>
  )
}
