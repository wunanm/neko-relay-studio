import { type RefObject, useLayoutEffect, useState } from 'react'

// Share one observer for the scrolling surface. Keep a wide overscan margin
// for keyboard navigation. A focused control or selection must survive a scroll.
type Entry = {
  observer: IntersectionObserver
  handlers: Map<Element, (entry: IntersectionObserverEntry) => void>
}
const pools = new WeakMap<Element, Entry>()
export function useViewport(ref: RefObject<HTMLElement>, selector: string) {
  const [mounted, show] = useState(() => typeof IntersectionObserver === 'undefined')
  useLayoutEffect(() => {
    const node = ref.current,
      root = node?.closest(selector)
    if (!root || !node || typeof IntersectionObserver === 'undefined') {
      show(true)
      return
    }
    let pool = pools.get(root)
    if (!pool) {
      const handlers: Entry['handlers'] = new Map()
      const observer = new IntersectionObserver(
        (entries) => {
          for (const item of entries) handlers.get(item.target)?.(item)
        },
        { root, rootMargin: '800px 0px' }
      )
      pool = { handlers, observer }
      pools.set(root, pool)
    }
    pool.handlers.set(node, (entry) => {
      const selection = window.getSelection()
      if (
        !entry.isIntersecting &&
        (node.contains(document.activeElement) ||
          node.querySelector('details[open]') ||
          (selection && !selection.isCollapsed && selection.containsNode(node, true)))
      )
        return
      show(entry.isIntersecting)
    })
    pool.observer.observe(node)
    return () => {
      pool.handlers.delete(node)
      pool.observer.unobserve(node)
      if (!pool.handlers.size) {
        pool.observer.disconnect()
        pools.delete(root)
      }
    }
  }, [ref, selector])
  return mounted
}
