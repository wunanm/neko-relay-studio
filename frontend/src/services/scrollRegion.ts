import { useLayoutEffect, type RefObject, type KeyboardEvent } from 'react'

// Skip empty scroll regions in the tab sequence. Re-evaluate on streamed
// output and on layout changes without moving the user's focus.
export function useScrollRegion(ref: RefObject<HTMLElement>) {
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const sync = () => {
      element.tabIndex =
        element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth ? 0 : -1
    }
    sync()
    const resize = new ResizeObserver(sync),
      content = new MutationObserver(sync)
    resize.observe(element)
    content.observe(element, { childList: true, subtree: true, characterData: true })
    return () => {
      resize.disconnect()
      content.disconnect()
    }
  })
}
export function scrollByKey(e: KeyboardEvent<HTMLElement>) {
  const area = e.currentTarget
  if (e.target !== area || e.ctrlKey || e.altKey || e.metaKey) return
  if (e.key === 'Home') area.scrollTop = 0
  else if (e.key === 'End') area.scrollTop = area.scrollHeight
  else return
  e.preventDefault()
}
