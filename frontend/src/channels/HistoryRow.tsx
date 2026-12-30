import { type ReactNode, useLayoutEffect, useRef } from 'react'
import { useViewport } from '../shared/useViewport'

// Plain history only. Forms, live progress, approvals and paired replies stay
// mounted. Keep a real search target for quote navigation outside the window.
export function HistoryRow({ id, children }: { id: string; children: ReactNode }) {
  const node = useRef<HTMLDivElement>(null)
  const mounted = useViewport(node, '.n-log')
  const measured = useRef(108)
  useLayoutEffect(() => {
    const el = node.current
    const box = el?.closest('.n-log')
    if (!el || !box || !mounted) return
    function measure() {
      if (!el || !box) return
      const rect = el.getBoundingClientRect()
      if (rect.height <= 0) return
      const delta = rect.height - measured.current
      measured.current = rect.height
      if (delta && rect.top + Math.min(rect.height, rect.height - delta) <= box.getBoundingClientRect().top)
        box.scrollTop += delta
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [mounted])
  return (
    <div ref={node} style={{ display: 'flow-root', ...(!mounted && { height: measured.current }) }}>
      {mounted ? (
        children
      ) : (
        <article data-id={id} aria-label="滚动查看历史消息" style={{ height: '100%', margin: 0 }} />
      )}
    </div>
  )
}
