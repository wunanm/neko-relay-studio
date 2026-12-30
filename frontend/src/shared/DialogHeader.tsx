import { X } from 'lucide-react'
import type { ReactNode } from 'react'

export function DialogHeader({
  children,
  closeLabel,
  onClose,
  disabled = false,
  sheet = false,
  titleId,
}: {
  children: ReactNode
  closeLabel: string
  onClose: () => void
  disabled?: boolean
  sheet?: boolean
  titleId?: string
}) {
  const Tag = sheet ? 'div' : 'header'
  return (
    <Tag className={sheet ? 'n-row' : undefined}>
      <h2 id={titleId} className={sheet ? 'n-fill' : undefined}>
        {children}
      </h2>
      <button
        type="button"
        className={sheet ? undefined : 'icon-tiny'}
        aria-label={closeLabel}
        disabled={disabled}
        onClick={onClose}
      >
        <X size={17} />
      </button>
    </Tag>
  )
}
