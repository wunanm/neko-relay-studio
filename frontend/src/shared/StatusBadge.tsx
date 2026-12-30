const icons = {
  success: 'M3 8l3 3 7-7',
  warn: 'M8 2l6 11H2z M8 6v3 M8 11h.01',
  danger: 'M3 3l10 10 M3 13L13 3',
  neutral: 'M3 8h10',
  info: 'M8 4v.1 M7 7h1v5 M7 12h2',
}
function tone(status: string, attention: boolean): keyof typeof icons {
  if (['failed', 'error', 'blocked', 'rejected', 'needs_revision'].includes(status)) return 'danger'
  if (attention || status.startsWith('awaiting_') || status === 'paused') return 'warn'
  if (['completed', 'succeeded', 'passed'].includes(status)) return 'success'
  if (['planning', 'running', 'verifying', 'testing'].includes(status)) return 'info'
  return 'neutral'
}

export function StatusBadge({
  status,
  label,
  attention = false,
  className,
}: {
  status: string
  label: string
  attention?: boolean
  className?: string
}) {
  const variant = tone(status, attention)
  return (
    <span className={className} data-tone={variant}>
      <svg
        aria-hidden="true"
        focusable="false"
        width="1em"
        height="1em"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={icons[variant]} />
      </svg>{' '}
      {label}
    </span>
  )
}
