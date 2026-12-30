import { useRef, useState } from 'react'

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
// Native modal dialogs make every node outside the dialog inert, including
// otherwise interactive popovers mounted at the document root.
export function popoverHost(trigger: HTMLElement | null) {
  return trigger?.closest('dialog[open]') ?? trigger?.ownerDocument.body ?? document.body
}
