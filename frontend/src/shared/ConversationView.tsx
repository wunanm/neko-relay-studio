import type { ReactNode, Ref, TextareaHTMLAttributes } from 'react'
import { keyedRows } from '../viewValues.ts'

// Keep device permissions in the caller. A bubble receives only rendered
// actions, so a phone cannot discover desktop tools by switching layout.
type BubbleProps = {
  id?: string
  mine: boolean
  compact?: boolean
  live?: boolean
  avatar?: ReactNode
  metadata: ReactNode
  children: ReactNode
  actions?: ReactNode
  related?: string
  hit?: boolean
  unconfirmed?: boolean
}
export function Bubble({
  id,
  mine,
  compact,
  live,
  avatar,
  metadata,
  children,
  actions,
  related,
  hit,
  unconfirmed,
}: BubbleProps) {
  const variant = compact
    ? ['chat-line', mine ? 'mine' : '', live ? 'chat-live' : ''].filter(Boolean).join(' ')
    : mine
      ? 'n-own'
      : ''
  return (
    <article
      className={variant}
      tabIndex={compact ? undefined : -1}
      data-id={id}
      data-also={related}
      data-hit={hit}
    >
      {!mine && avatar}
      <div className={compact ? 'phone-content' : 'n-content'}>
        <div className={compact ? 'phone-meta' : 'n-meta'}>{metadata}</div>
        <div className={compact ? 'phone-bubble' : 'n-bubble'}>
          {children}
          {unconfirmed && <small>调用暂无回执，请核对账本，不会自动重发。</small>}
        </div>
        {actions}
      </div>
    </article>
  )
}

type EntryProps = {
  input: TextareaHTMLAttributes<HTMLTextAreaElement>
  inputRef?: Ref<HTMLTextAreaElement>
  compact?: boolean
  disabled: boolean
  pending?: boolean
  hint: string
  details?: string
  label: string
  icon?: ReactNode
  send?: () => void
}
export function MessageEntry({
  input,
  inputRef,
  compact,
  disabled,
  pending,
  hint,
  details,
  label,
  icon,
  send,
}: EntryProps) {
  const field = (
    <textarea
      {...input}
      ref={inputRef}
      aria-describedby={compact ? 'chatHint' : undefined}
      maxLength={32000}
      rows={2}
    />
  )
  const action = (
    <button
      type={send ? 'button' : 'submit'}
      id={compact ? 'chatSend' : undefined}
      className={compact ? 'primary' : 'n-primary'}
      disabled={disabled || pending}
      aria-busy={pending}
      onClick={send}
    >
      {icon}
      {label}
    </button>
  )
  const summary = (
    <small id={compact ? 'chatHint' : undefined} className={compact ? undefined : 'n-fill'} title={details}>
      {hint}
    </small>
  )
  if (compact)
    return (
      <>
        <div className="chat-entry">
          {field}
          {action}
        </div>
        {summary}
      </>
    )
  return (
    <>
      {field}
      <div className="n-row">
        {summary}
        {action}
      </div>
    </>
  )
}

export function QuoteStrip({
  title,
  text,
  cancel,
  compact,
  disabled,
  icon,
}: {
  title: string
  text: string
  cancel: () => void
  compact?: boolean
  disabled?: boolean
  icon?: ReactNode
}) {
  return (
    <div className={compact ? 'row' : 'n-row'} id={compact ? 'chatReply' : undefined}>
      <small className={compact ? 'quote-text' : 'n-fill n-cut'}>
        {title} · {text}
      </small>
      <button
        type="button"
        disabled={disabled}
        aria-label={compact ? `取消${title}` : '取消引用'}
        onClick={cancel}
      >
        {icon ?? '取消'}
      </button>
    </div>
  )
}
export function DecisionOptions({
  options,
  answer,
  choose,
  compact,
  disabled,
}: {
  options: string[]
  answer?: string
  choose: (value: string) => void
  compact?: boolean
  disabled?: boolean
}) {
  return (
    <div className={compact ? 'chat-options' : 'n-row n-decisions'}>
      {keyedRows(options).map(({ item, rowKey }) => (
        <button
          type="button"
          key={rowKey}
          disabled={disabled}
          className={compact ? undefined : 'n-btn'}
          aria-pressed={answer === undefined ? undefined : answer === item}
          onClick={() => choose(item)}
        >
          {item || '自己填写'}
        </button>
      ))}
    </div>
  )
}

type TransferSource = {
  kind: string
  sender?: string
  text: string
  collapsed?: boolean | number
  unconfirmed?: boolean
}
export function TransferAction({
  message,
  available,
  disabled,
  compact,
  select,
}: {
  message: TransferSource
  available: boolean
  disabled?: boolean
  compact?: boolean
  select: () => void
}) {
  if (
    !available ||
    message.kind !== 'reply' ||
    message.collapsed ||
    message.unconfirmed ||
    !message.text.trim() ||
    !message.sender ||
    message.sender === 'user' ||
    message.sender === 'system'
  )
    return null
  return (
    <button
      type="button"
      className={compact ? 'chat-transfer' : undefined}
      disabled={disabled}
      onClick={select}
    >
      交接
    </button>
  )
}
