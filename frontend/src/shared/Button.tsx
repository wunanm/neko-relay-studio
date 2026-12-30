import type { ButtonHTMLAttributes } from 'react'

type Props = ButtonHTMLAttributes<HTMLButtonElement> & {
  busy?: boolean
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
}
export function Button({
  variant = 'secondary',
  busy = false,
  disabled = false,
  className,
  type = 'button',
  ...props
}: Props) {
  return (
    <button
      {...props}
      type={type}
      data-variant={variant}
      className={className ? `neko-button ${className}` : 'neko-button'}
      disabled={disabled || busy}
      aria-busy={busy || props['aria-busy']}
    />
  )
}
