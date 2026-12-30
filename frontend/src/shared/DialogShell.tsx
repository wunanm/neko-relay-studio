import { type ReactNode, useLayoutEffect, useRef } from 'react'

type Name =
  | { 'aria-label': string; 'aria-labelledby'?: never }
  | { 'aria-labelledby': string; 'aria-label'?: never }

type Props = Name & {
  id?: string
  className?: string
  'aria-describedby'?: string
  children: ReactNode
  shown?: boolean
  initialFocus?: string
  drawer?: boolean
  dismissOnBackdrop?: boolean
  onDismiss: () => void
}

// The owner decides when dismissal is allowed. A cancelled request must not
// close a busy form or accept a confirmation. Never use a delayed close event
// to change application state after a rapid reopen.
export function DialogShell({
  children,
  shown = true,
  initialFocus,
  drawer = false,
  onDismiss,
  dismissOnBackdrop = false,
  ...props
}: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const backdropPointer = useRef<number>()
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog || !shown) return
    const doc = dialog.ownerDocument
    const trigger = doc.activeElement
    const media = drawer ? doc.defaultView?.matchMedia('(min-width: 1060px)') : undefined
    function display(el: HTMLDialogElement) {
      const focused = doc.activeElement
      const restoreInside = focused instanceof HTMLElement && el.contains(focused)
      if (el.open) el.close()
      if (media?.matches) el.show()
      else el.showModal()
      if (restoreInside && focused.isConnected) focused.focus({ preventScroll: true })
    }
    const resize = () => display(dialog)
    display(dialog)
    if (initialFocus) dialog.querySelector<HTMLElement>(initialFocus)?.focus({ preventScroll: true })
    media?.addEventListener('change', resize)
    return () => {
      media?.removeEventListener('change', resize)
      backdropPointer.current = undefined
      const hadFocus = dialog.contains(doc.activeElement) || doc.activeElement === doc.body
      if (dialog.open) dialog.close()
      if (
        hadFocus &&
        trigger instanceof HTMLElement &&
        trigger.isConnected &&
        !trigger.matches(':disabled') &&
        !dialog.contains(trigger) &&
        (doc.activeElement === doc.body || dialog.contains(doc.activeElement))
      )
        trigger.focus({ preventScroll: true })
    }
  }, [shown, drawer, initialFocus])
  function outside(x: number, y: number) {
    const rect = ref.current?.getBoundingClientRect()
    return !!rect && (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom)
  }
  return (
    <dialog
      {...props}
      ref={ref}
      onCancel={(event) => {
        event.preventDefault()
        if (shown && event.currentTarget.open) onDismiss()
      }}
      onKeyDown={(event) => {
        if (
          drawer &&
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          !event.currentTarget.matches(':modal')
        ) {
          event.preventDefault()
          onDismiss()
        }
      }}
      onPointerDown={(event) => {
        backdropPointer.current =
          dismissOnBackdrop &&
          event.button === 0 &&
          event.isPrimary &&
          event.target === event.currentTarget &&
          outside(event.clientX, event.clientY)
            ? event.pointerId
            : undefined
      }}
      onPointerCancel={() => {
        backdropPointer.current = undefined
      }}
      onPointerUp={(event) => {
        const down = backdropPointer.current
        backdropPointer.current = undefined
        if (
          dismissOnBackdrop &&
          down === event.pointerId &&
          event.target === event.currentTarget &&
          outside(event.clientX, event.clientY)
        )
          onDismiss()
      }}
    >
      {children}
    </dialog>
  )
}
