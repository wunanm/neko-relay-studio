import { useLayoutEffect, useRef, useState } from 'react'

export function useAction() {
  const pending = useRef(false)
  const [busy, setBusy] = useState(false),
    [error, fail] = useState('')
  async function run(fn: () => Promise<unknown>) {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    fail('')
    try {
      await fn()
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return { busy, error, run }
}
export function ask(message: string) {
  return new Promise<boolean>((resolve) => {
    const dialog = document.createElement('dialog')
    dialog.className = 'neko-confirm'
    const text = document.createElement('p')
    text.textContent = message
    dialog.append(text)
    for (const label of ['取消', '确认']) {
      const b = document.createElement('button')
      b.textContent = label
      b.className = `btn-orca${label === '确认' ? ' btn-orca-teal' : ''}`
      b.onclick = () => dialog.close(label)
      dialog.append(b)
    }
    dialog.onclose = () => {
      dialog.remove()
      resolve(dialog.returnValue === '确认')
    }
    document.body.append(dialog)
    dialog.showModal()
  })
}
export function useDialog(open: boolean, close: () => void, blocked: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const latest = useRef({ close, blocked })
  latest.current = { close, blocked }
  const fromBackdrop = useRef(false)
  useLayoutEffect(() => {
    const box = ref.current
    if (!open || !box) return
    const previous = document.activeElement as HTMLElement | null
    const background = Array.from(
      document.querySelectorAll<HTMLElement>('.orca-ide > *, .desktop-titlebar, .n-app > *')
    ).filter((n) => !n.contains(box) && !n.inert)
    background.forEach((n) => {
      n.inert = true
    })
    box.tabIndex = -1
    const fields = box.querySelectorAll<HTMLElement>('input:not([type=hidden],[type=file]), textarea, select')
    const first = Array.from(fields).find((el) => !el.matches(':disabled') && el.getClientRects().length)
    ;(first ?? box).focus({ preventScroll: true })
    function keys(e: KeyboardEvent) {
      if (e.isComposing || e.defaultPrevented || document.querySelector('dialog[open]') || !box) return
      if (e.key === 'Escape') {
        if (CSS.supports('selector(select:open)') && box.querySelector('select:open')) return
        e.preventDefault()
        if (!latest.current.blocked) latest.current.close()
      }
      if (e.key === 'Enter' && e.ctrlKey && !document.querySelector('.model-menu,.effort-menu')) {
        e.preventDefault()
        if (!latest.current.blocked) box.querySelector('form')?.requestSubmit()
      }
      if (e.key !== 'Tab') return
      const items = [
        ...box.querySelectorAll<HTMLElement>('button,input,textarea,select,summary,[tabindex]'),
      ].filter(
        (n) =>
          n.tabIndex >= 0 && !n.matches(':disabled') && !n.closest('[inert]') && n.getClientRects().length
      )
      const index = items.indexOf(document.activeElement as HTMLElement)
      const matchesIndexEShiftKey = () => {
        return index === -1 || (e.shiftKey ? index === 0 : index === items.length - 1)
      }
      if (matchesIndexEShiftKey()) {
        e.preventDefault()
        ;(e.shiftKey ? items.at(-1) : items[0])?.focus()
      }
    }
    document.addEventListener('keydown', keys)
    return () => {
      document.removeEventListener('keydown', keys)
      background.forEach((n) => {
        n.inert = false
      })
      previous?.focus()
    }
  }, [open])
  return { ref, fromBackdrop }
}
