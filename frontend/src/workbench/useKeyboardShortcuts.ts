import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react'

export function useKeyboardShortcuts(paused: boolean, collapse: Dispatch<SetStateAction<boolean>>) {
  const searchBox = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (paused) return
    const shortcuts = (event: KeyboardEvent) => {
      if (!event.ctrlKey || document.querySelector('[role="dialog"],dialog[open]')) return
      if (event.key.toLowerCase() === 'k') {
        event.preventDefault()
        collapse(false)
        requestAnimationFrame(() => searchBox.current?.focus())
      }
      if (
        event.key.toLowerCase() === 'b' &&
        !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)
      ) {
        event.preventDefault()
        collapse((collapsed) => !collapsed)
      }
    }
    window.addEventListener('keydown', shortcuts)
    return () => window.removeEventListener('keydown', shortcuts)
  }, [paused, collapse])
  return searchBox
}
