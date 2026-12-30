import type { ReactNode } from 'react'
import type { SummaryCard } from '../../../packages/protocol/readOnlyCards.mts'
import { keyedRows } from '../viewValues'
import { Button } from './Button'

type ApprovalProps = {
  plan: boolean
  version: number
  effect: ReactNode
  children: ReactNode
  icon?: ReactNode
  compact?: boolean
  status?: string
}
// The action stays bound to the original snapshot in each controller.
// No approval action exists in the read-only view.
export function ApprovalCard({ plan, version, effect, children, icon, compact, status }: ApprovalProps) {
  const Heading = compact ? 'h1' : 'h3'
  return (
    <section className={compact ? 'phone-approval' : 'ns-approval'} aria-label="本次审批">
      {compact && <p className="kicker">审批 · 计划 v{version}</p>}
      <Heading>
        {icon}
        {status ?? (plan ? '确认计划' : '核对交付')}
        {!compact && <small>v{version}</small>}
      </Heading>
      <p>{effect}</p>
      {children}
    </section>
  )
}

export function ApprovalAction({
  label,
  accept,
  disabled,
  onClick,
  compact,
  icon,
}: {
  label: string
  accept: boolean
  disabled?: boolean
  onClick: () => void
  compact?: boolean
  icon?: ReactNode
}) {
  return (
    <Button
      type="button"
      variant={accept ? 'primary' : 'danger'}
      disabled={disabled}
      className={accept ? (compact ? 'primary' : 'core-primary') : undefined}
      onClick={onClick}
    >
      {icon}
      {label}
    </Button>
  )
}

type DeliveryProps = {
  title: string
  children: ReactNode
  files?: number
  compact?: boolean
  stamp?: string
  open?: () => void
}
export function Delivery({ title, children, files, compact, stamp, open }: DeliveryProps) {
  return (
    <div className={compact ? 'chat-card chat-delivery' : undefined}>
      {compact ? (
        <strong>已交付 · {title}</strong>
      ) : (
        <>
          <small>已交付 · {stamp}</small>
          <h3>{title}</h3>
        </>
      )}
      {children}
      {compact && !!files && <small>共 {files} 份文件</small>}
      {(!compact || open) && (
        <button type="button" className={compact ? undefined : 'n-btn'} disabled={!open} onClick={open}>
          {compact ? '查看任务' : open ? `查看交付 · ${files} 份文件` : '任务已移除'}
        </button>
      )}
    </div>
  )
}

export function StepProgress({
  done,
  total,
  compact,
  children,
}: {
  done: number
  total: number
  compact?: boolean
  children?: ReactNode
}) {
  if (compact) return <progress max={total || 1} value={total ? done : undefined} aria-label="已完成步骤" />
  return (
    <div role="progressbar" aria-label="完成步骤" aria-valuenow={done} aria-valuemax={total}>
      {children}
    </div>
  )
}

// Read-only model output is separate from the live approval and delivery controls.
export function TaskSummaryCard({ card }: { card: SummaryCard }) {
  const { kind, title, items } = card
  const comparison = kind === 'RoundResult'
  return (
    <section className="neko-interactive nd-data n-summary-card" data-summary={kind} aria-label={title}>
      <small>{comparison ? '方案对比' : kind === 'Diagnostics' ? '诊断建议' : '任务摘要'} · 仅供参考</small>
      <strong>{title}</strong>
      {comparison ? (
        <table aria-label={title}>
          <tbody>
            {keyedRows(items).map(({ item, rowKey }) => {
              const [name, ...values] = item.split('|')
              return (
                <tr key={rowKey}>
                  <th scope="row">{name}</th>
                  {keyedRows(values).map(({ item: value, rowKey: key }) => (
                    <td key={key}>{value}</td>
                  ))}
                </tr>
              )
            })}
          </tbody>
        </table>
      ) : (
        <dl>
          {keyedRows(items).map(({ item, rowKey }) => {
            const [key, value] = item.split('|')
            return (
              <div key={rowKey}>
                <dt>{key}</dt>
                <dd>{value}</dd>
              </div>
            )
          })}
        </dl>
      )}
    </section>
  )
}
