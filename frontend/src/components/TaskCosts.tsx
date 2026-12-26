import { useCallback } from 'react'
import { useOnChange } from '../useOnChange'
import { keyedRows } from '../viewValues'
import { useState } from 'react'
import { core, coreLabel, nameOf, type Entry, type Task } from '../services/core'
import { fetchJson } from '../services/api'

type Notice = {
  channel: string
  task: string
  status: string
  created: number
  delivery: string
  elapsed?: number
}
type History = { active: string[]; recent: Notice[] }
const labels: Record<string, string> = {
  feishu: '飞书',
  wecom: '企业微信',
  dingtalk: '钉钉',
  telegram: 'Telegram',
  bark: 'Bark',
  json: '自定义 JSON',
}
const amount = (rows: Entry[], value: (e: Entry) => number | null | undefined) => {
  const known = rows.flatMap((e) => value(e) ?? [])
  return known.length ? `¥${known.reduce((sum, n) => sum + Math.round(n * 1e6), 0) / 1e6}` : '—'
}
export function TaskCosts({ task }: { task: Task }) {
  const [entries, setEntries] = useState<Entry[]>()
  const [notice, setNotice] = useState<History>()
  const [version, reload] = useState(0)
  const [message, show] = useState('')
  const { id, updatedAt, orchestration: s } = task
  useOnChange(
    [updatedAt, version],
    useCallback(() => {
      let current = true
      show('')
      core
        .ledger(id)
        .then(({ ledger }) => {
          if (current) setEntries(ledger)
        })
        .catch((e) => {
          if (current) show(e.message)
        })
      fetchJson<History>('/api/orchestration/notifications', { cache: 'no-store' })
        .then((rows) => {
          if (current) setNotice(rows)
        })
        .catch(() => {
          if (current) setNotice(undefined)
        })
      return () => {
        current = false
      }
    }, [id])
  )
  const live = (entries ?? []).filter((e) => e.phase !== 'released')
  const pending = live.filter((e) => ['pending_usage', 'pending_bill', 'unresolved'].includes(e.phase))
  const holds = live.filter((e) => e.billedCny == null && e.reservedCny != null)
  const tools = live.filter((e) => e.kind === 'tool').length,
    children = live.filter((e) => e.kind === 'subtask').length
  const spent = live.filter((e) => e.billedCny != null)
  const unknown = live.filter((e) => e.billedCny == null && e.reservedCny == null).length
  const consultations = live.filter((e) => e.kind === 'consultation').length
  const cap = s.policy.budgets.maxCalls,
    used = live.length - consultations,
    left = cap - used
  const over = live.some((e) => e.billedCny != null && e.reservedCny != null && e.billedCny > e.reservedCny)
  const groups = new Map<string, Entry[]>()
  for (const row of live) {
    const key = `${row.agentId}\0${row.providerId}\0${row.modelId}`
    const bucket = groups.get(key) ?? []
    bucket.push(row)
    groups.set(key, bucket)
  }
  return (
    <>
      {entries && (
        <details>
          <summary>
            本任务 · 调用 {used} / {cap}
            {!!consultations && ` · 另有 ${consultations} 次咨询`} · 待核 {pending.length} 笔
          </summary>
          <p>
            主计划 {used - tools - children} · 子任务 {children} · 工具 {tools} · 已结算{' '}
            {amount(spent, (e) => e.billedCny)} · 未结算预留{' '}
            {amount(holds, (e) => Math.max(e.reservedCny ?? 0, e.estimatedCny ?? 0))}
          </p>
          {unknown > 0 && <small>另有 {unknown} 笔未返回价格，金额未计入上述合计。</small>}
          {(left <= 0 || over || pending.some((e) => e.phase === 'unresolved')) && (
            <p aria-live="polite" aria-atomic="true">
              {left <= 0 && '调用次数已用完。'}
              {over && '有实扣高于预留的记录。'}
              {pending.some((e) => e.phase === 'unresolved') && '有逾期回执，请到账本核对。'}
            </p>
          )}
          {[...groups].map(([key, rows]) => {
            const sample = rows[0],
              known = rows.filter((e) => e.inputTokens != null && e.outputTokens != null)
            const pending = rows.filter(
              (e) => e.phase.startsWith('pending') || e.phase === 'unresolved'
            ).length
            return (
              <p key={key} style={{ overflowWrap: 'anywhere' }}>
                {sample.kind === 'tool' ? 'MCP' : nameOf(sample.agentId)} · {sample.modelId} · {rows.length}{' '}
                次
                {known.length > 0 &&
                  ' · 输入 ' +
                    known.reduce((n, e) => n + (e.inputTokens ?? 0), 0) +
                    ' / 输出 ' +
                    known.reduce((n, e) => n + (e.outputTokens ?? 0), 0) +
                    ' Token（' +
                    known.length +
                    ' 笔）'}
                {` · 实扣 ${amount(rows, (e) => e.billedCny)}`}
                {pending ? ` · 待核 ${pending} 笔` : ''}
              </p>
            )
          })}
        </details>
      )}
      {message && <small role="alert">{message}</small>}
      {notice && (
        <details>
          <summary>工作机通知 · {notice.active.map((c) => labels[c] ?? c).join('、') || '已关闭'}</summary>
          <small>仅显示任务代号与状态。已接收表示服务端确认，手机送达时间由通知渠道决定。</small>
          {keyedRows(notice.recent).map(({ item: n, rowKey }) => (
            <p key={rowKey}>
              {new Date(n.created).toLocaleTimeString()} · {labels[n.channel] ?? n.channel} · {n.task} ·{' '}
              {coreLabel(n.status)} ·{' '}
              {n.delivery === 'accepted' ? '已接收' : n.delivery === 'failed' ? '失败' : '待确认'}{' '}
              {n.elapsed != null && `${n.elapsed} ms`}
            </p>
          ))}
          {!notice.recent.length && <p>暂无记录</p>}
          <button type="button" className="btn-orca" onClick={() => reload((n) => n + 1)}>
            刷新状态
          </button>
        </details>
      )}
    </>
  )
}
