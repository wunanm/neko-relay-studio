import type React from 'react'
export function AvatarFrame({
  interactive,
  portrait,
  onClick,
  children,
  className,
  style,
  title,
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { interactive: boolean; portrait?: string }) {
  if (!interactive)
    return (
      <span className={className} data-avatar={portrait} style={style}>
        {children}
      </span>
    )
  return (
    <button
      type="button"
      aria-label={title || '播放头像动画'}
      title={title}
      className={className}
      style={style}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

export function MoonBadge({ iconSize }: { iconSize?: number }) {
  return (
    <svg aria-hidden="true" width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none">
      <path
        d="M18.5 15.2A7.5 7.5 0 0 1 8.8 5.5A7.5 7.5 0 1 0 18.5 15.2Z"
        fill="#7DD3FC"
        fillOpacity="0.32"
        stroke="#7DD3FC"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="16.5" cy="7.5" r="1.3" fill="#FCD16A" />
    </svg>
  )
}
