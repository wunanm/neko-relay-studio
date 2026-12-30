import { Wallet } from 'lucide-react'
import type { Consultations } from './useRoom'

type Props = { summary: Consultations; tokens?: number; compact?: boolean }
export function UsageSummaryBar({ summary, tokens, compact = false }: Props) {
  const { calls, cost, active, missing, open } = summary
  const detail = [cost, missing ? `缺少用量回执 ${missing} 笔` : ''].filter(Boolean).join('\n')
  return (
    <button
      type="button"
      className={compact ? 'n-usage-summary n-usage-compact' : 'n-usage-summary'}
      aria-label={`查看咨询账本，${calls} 次调用`}
      title={detail || '查看本会话咨询账本'}
      onClick={open}
      disabled={!open}
    >
      <span>
        <Wallet size={14} aria-hidden="true" />
        咨询 {calls} 次{active > 0 && ` · ${active} 进行中`}
      </span>
      {tokens !== undefined && <small>{tokens.toLocaleString()} 输入 + 输出 Token</small>}
      {compact ? missing > 0 && <small>待核对 {missing}</small> : detail && <small>{detail}</small>}
    </button>
  )
}
