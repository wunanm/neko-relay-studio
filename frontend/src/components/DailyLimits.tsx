import { useState, useEffect } from 'react'
import { fetchJson } from '../services/api'
import { core, nameOf } from '../services/core'
import { catSeat } from '../services/models'
type Cap = { calls?: number; cny?: number }
type Usage = { calls: number; micros: number; unknown: number }
type Report = {
  policy: { version: number; day: Cap; members: Record<string, Cap> }
  usage: { day: Usage; members: Record<string, Usage>; date: string }
}
const route = '/api/orchestration/budgets'
export function DailyLimits() {
  const [data, set] = useState<Report>()
  const [ids, list] = useState<string[]>([])
  const [message, note] = useState('')
  const [saving, lock] = useState(false)
  useEffect(() => {
    let live = true
    Promise.all([fetchJson<Report>(route), core.registry()])
      .then(([value, registry]) => {
        if (!live) return
        set(value)
        list([...new Set(registry.agents.map((a) => catSeat(a.agentId)))])
      })
      .catch((e) => {
        if (live) note(e.message)
      })
    return () => {
      live = false
    }
  }, [])
  if (!data) return <p>{message || '读取预算…'}</p>
  const { policy, usage } = data
  function row(id: string, cap: Cap, spent?: Usage) {
    const label = id ? nameOf(id.startsWith('neko:gemini-') ? `${id}-medium` : id) : '所有任务'
    return (
      <div key={id} className="nt-limits">
        <span>
          {label} · {spent?.calls ?? 0} 次 · 已占用 ¥{(spent?.micros ?? 0) / 1e6} · 金额未知{' '}
          {spent?.unknown ?? 0} 笔
        </span>
        {((cap.calls != null && (spent?.calls ?? 0) >= cap.calls) ||
          (cap.cny != null && ((spent?.micros ?? 0) >= cap.cny * 1e6 || !!spent?.unknown))) && (
          <small aria-live="polite" aria-atomic="true">
            {cap.cny != null && spent?.unknown ? '有金额待核，无法继续预留。' : '已到达每日上限。'}
          </small>
        )}
        {(['calls', 'cny'] as const).map((k) => (
          <label key={k}>
            {k === 'calls' ? '调用上限' : '费用上限（元）'}
            <input
              type="number"
              className="orca-input"
              min={k === 'calls' ? 1 : 0}
              step={k === 'calls' ? 1 : 0.000001}
              placeholder="不限"
              value={cap[k] ?? ''}
              aria-label={label + k}
              onChange={(e) => {
                const next = { ...cap, [k]: e.target.value === '' ? undefined : Number(e.target.value) }
                const members = { ...policy.members }
                if (id) {
                  if (next.calls == null && next.cny == null) delete members[id]
                  else members[id] = next
                }
                set({ usage, policy: { ...policy, members, day: id ? policy.day : next } })
                note('')
              }}
            />
          </label>
        ))}
      </div>
    )
  }
  return (
    <details>
      <summary>
        每日预算 · {usage.date} UTC · {usage.day.calls} 次调用
      </summary>
      <p>仅限统一编排，换档共用成员额度。金额含未结算预留，设金额上限后，无法估价的调用会暂停。留空不限。</p>
      {row('', policy.day, usage.day)}
      {ids.map((id) => row(id, policy.members[id] ?? {}, usage.members[id]))}
      <button
        type="button"
        disabled={saving}
        className="btn-orca"
        onClick={async () => {
          lock(true)
          try {
            set(await fetchJson<Report>(route, { method: 'POST', body: JSON.stringify(policy) }))
            note('已保存。新预留按此上限核对。')
          } catch (e) {
            note((e as Error).message)
          } finally {
            lock(false)
          }
        }}
      >
        保存每日预算
      </button>
      <small aria-live="polite" aria-atomic="true">
        {message}
      </small>
    </details>
  )
}
