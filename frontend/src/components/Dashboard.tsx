import '../styles/dialogs.css'
import { Activity, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { relayApi } from '../services/api'
import { keyedRows } from '../viewValues'

export type Report = Awaited<ReturnType<typeof relayApi.limits>>

const fmt = (s?: number) =>
  s && Number.isFinite(s)
    ? new Date(s).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : ''

function countdown(targetMs?: number): string {
  if (!targetMs || !Number.isFinite(targetMs)) return ''
  const diffMin = Math.max(0, Math.round((targetMs - Date.now()) / 60000))
  if (diffMin <= 0) return '即将重置'
  const days = Math.floor(diffMin / 1440)
  const hours = Math.floor((diffMin % 1440) / 60)
  const mins = diffMin % 60
  if (days > 0) return `${days} 天 ${hours} 小时后重置`
  if (hours > 0) return `${hours} 小时 ${mins} 分后重置`
  return `${mins} 分钟后重置`
}

function fmtPct(v: number): string {
  const rounded = Math.round(v * 10) / 10
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`
}

const labels: Record<string, string> = {
  easy: '简单',
  normal: '常规',
  hard: '复杂',
  planner: '规划',
  worker: '实现',
  reviewer: '审查',
  advisor: '建议',
}

function Line({ title, value, time }: { title: string; value: number; time?: number }) {
  const safeVal = Math.max(0, Math.min(100, Math.round(value * 10) / 10))
  const tip = time ? `${fmt(time)}（${countdown(time)}）` : ''
  return (
    <div className="qline" title={tip}>
      <span>{title}</span>
      <div>
        <i style={{ width: `${safeVal}%`, background: safeVal < 15 ? '#fb7185' : undefined }} />
      </div>
      <b>{fmtPct(safeVal)}</b>
    </div>
  )
}

export function Dashboard({
  data,
  loading,
  refresh,
  online,
  error,
  children,
}: {
  data?: Report
  loading: boolean
  refresh: () => void
  online: boolean
  error: string
  children: React.ReactNode
}) {
  const [tab, set] = useState(0)
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) tick((n) => n + 1)
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [])
  const m = data?.money,
    b = m?.bill
  const cat = (data?.neko || '').split('\n').flatMap((row) => {
    const [g, p, v, t] = row.split('\t')
    return /^\d+(\.\d+)?%$/.test(v) ? [{ g, p, v: parseFloat(v), t: Date.parse(t) }] : []
  })
  const records = data?.performance || []
  const codexLive = Boolean(data?.source && !data.source.includes('快照'))
  const nekoLive = Boolean(data?.nekoSource && data.nekoSource !== 'agy CLI')

  const renderArticleHeader = () => {
    return (
      <article>
        <header>
          猫猫{' '}
          <small>
            {nekoLive
              ? Date.now() - Date.parse(data?.nekoAt || '') > 90000
                ? '本机快照'
                : '本机同步'
              : 'Antigravity'}
          </small>
        </header>
        {keyedRows(cat).map(({ item: x, rowKey }) => (
          <Line
            key={rowKey}
            title={
              (x.g.startsWith('Gemini') ? 'Gemini' : '小克/GPT') + (x.p.includes('Weekly') ? ' 周' : ' 5h')
            }
            value={x.v}
            time={x.t}
          />
        ))}
        {!cat.length && <small>{data?.neko || '等待数据'}</small>}
        <details>
          <summary>重置时间{data?.nekoAt ? ` · 更新 ${fmt(Date.parse(data.nekoAt))}` : ''} </summary>
          {data?.nekoSource && <div>{data.nekoSource}</div>}
          {keyedRows(cat).map(({ item: x, rowKey }) => (
            <div key={rowKey}>
              {x.g.startsWith('Gemini') ? 'Gemini' : '小克/GPT'} {x.p.includes('Weekly') ? '每周' : '5 小时'}
              ：{Number.isFinite(x.t) ? `${countdown(x.t)}（${fmt(x.t)}）` : '暂未触发计时'}
            </div>
          ))}
        </details>
      </article>
    )
  }
  return (
    <section className="dash">
      <div className="dashbar">
        <Activity size={16} />
        {['剩余额度', '本次用量', '历史表现'].map((x, i) => (
          <button type="button" key={x} aria-pressed={tab === i} onClick={() => set(i)}>
            {x}
          </button>
        ))}
        <small
          className="ml-auto"
          style={{ color: 'var(--fg-1)', fontSize: 12 }}
          title="发消息/协作推进后即刻同步 · 前台每 5 秒检查猫猫本机数据，Codex 每 20 秒更新 · 倒计时归零自动刷新"
        >
          {online ? '● 自动同步' : ''}
        </small>
        <button
          type="button"
          title="立即检测成员并刷新实时额度"
          disabled={!online || loading}
          onClick={refresh}
        >
          <RefreshCw size={13} className={loading ? 'spin' : ''} />
          {loading ? '查询中' : '刷新'}
        </button>
      </div>
      {error && <small>{error}</small>}
      {tab === 0 && (
        <div className="cards">
          <article>
            <header>
              Codex
              <small>{codexLive ? 'CLI 实时' : '本机快照'}</small>
            </header>
            {keyedRows(data?.windows ?? [], (item) => item.minutes)?.map(({ item: w, rowKey }) => (
              <Line
                key={rowKey}
                title={w.minutes === 10080 ? '周额度' : `${w.minutes / 60} 小时`}
                value={100 - w.used}
                time={w.reset * 1000}
              />
            ))}
            {!data?.windows?.length && <small>{loading ? '读取中' : '未取得额度'}</small>}
            <details>
              <summary>更新 {fmt(Date.parse(data?.at || ''))}</summary>
              <div>
                {data?.source}
                {data?.planType ? ` · ${data.planType.toUpperCase()}` : ''}
                {typeof data?.resetCredits === 'number' && data.resetCredits > 0
                  ? ` · 含 ${data.resetCredits} 次重置机会`
                  : ''}
              </div>
              {data?.windows?.map((w) => (
                <div key={w.minutes}>
                  {w.minutes === 10080 ? '周限额' : `${w.minutes / 60}h`}：{countdown(w.reset * 1000)}（
                  {fmt(w.reset * 1000)}）
                </div>
              ))}
            </details>
          </article>
          {renderArticleHeader()}
          <article>
            <header>
              大肥鱼 <small>百炼</small>
            </header>
            <strong>{typeof m?.coupons === 'number' ? `¥ ${m.coupons.toFixed(2)}` : '—'}</strong>
            <small>有效代金券合计</small>
            <details>
              <summary>
                {m?.error ||
                  (!b
                    ? loading
                      ? '查询中'
                      : '账单不可用'
                    : b.posted
                      ? `今日 ¥ ${b.pretax.toFixed(2)}`
                      : '今日尚未出账')}
              </summary>
              抵扣 ¥{b?.offset ?? '—'} · 现金 ¥{b?.cash ?? '—'}
              <br />
              更新 {fmt(m?.at)} · 自动缓存 2 分钟，手动刷新跳过缓存，账单可能延迟
            </details>
          </article>
        </div>
      )}
      {tab === 1 && <div className="stats">{children}</div>}
      {tab === 2 && (
        <div className="stats">
          <small>按难度、角色和模型汇总已结束的协作轮次。验收和返工为团队结果，Token 为该成员实测。</small>
          {!records.length && <p>还没有已结算的协作轮次。暂无历史加减分。</p>}
          {keyedRows(records, (item) => [item.model, item.role, item.level]).map(({ item: r, rowKey }) => (
            <div key={rowKey}>
              <b>
                {r.model} · {labels[r.role]} / {labels[r.level]}
              </b>
              　评分 {r.score.toFixed(1)}
              <br />
              通过 {r.successes}/{r.attempts} · 返工 {Math.round((r.reworks / r.attempts) * 100)}% ·{' '}
              {r.metered
                ? `${Math.round(r.tokens / r.metered).toLocaleString()} Token/轮（${r.metered} 轮）`
                : '未计量'}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
