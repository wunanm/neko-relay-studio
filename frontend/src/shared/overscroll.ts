const lists = '.n-log, .n-index > .n-scroll, #feed'
const ignore =
  'input, textarea, select, [contenteditable], [draggable=true], [role=slider], [role=separator], dialog, [role=dialog], [role=menu], [aria-modal=true]'

function edge(list: Element) {
  const end = list.scrollHeight - list.clientHeight
  if (end < 2 || list.scrollTop < 0 || list.scrollTop > end + 1) return 0
  return list.scrollTop <= 1 ? 1 : end - list.scrollTop <= 1 ? -1 : 0
}

function nested(node: Element, list: Element) {
  for (let el: Element | null = node; el && el !== list; el = el.parentElement) {
    const style = getComputedStyle(el)
    if (
      style.touchAction === 'none' ||
      (el.scrollHeight > el.clientHeight && /auto|scroll/.test(style.overflowY)) ||
      (el.scrollWidth > el.clientWidth && /auto|scroll/.test(style.overflowX))
    )
      return true
  }
  return false
}

// Relative offsets leave the list viewport, scroll position and fixed menus alone.
function visibleRows(list: Element, direction: number, rows: Set<Animation>) {
  const bounds = list.getBoundingClientRect()
  let el = direction > 0 ? list.firstElementChild : list.lastElementChild
  while (el) {
    const rect = el.getBoundingClientRect()
    if (direction > 0 ? rect.top >= bounds.bottom : rect.bottom <= bounds.top) break
    if (rect.height && /^(static|relative)$/.test(getComputedStyle(el).position)) {
      const animation = el.animate(
        { position: ['relative', 'relative'], top: ['0px', `${direction * 26}px`] },
        { duration: 240, easing: 'ease-in' }
      )
      animation.pause()
      animation.onfinish = () => rows.delete(animation)
      rows.add(animation)
    }
    el = direction > 0 ? el.nextElementSibling : el.previousElementSibling
  }
}

export function installOverscroll(root: Document): () => void {
  const view = root.defaultView
  if (!view?.Element.prototype.animate) return () => {}
  const media = view.matchMedia('(prefers-reduced-motion: reduce)')
  const reduced = () => media.matches || root.documentElement.dataset.motion === 'reduce'
  const skip = () => reduced() || root.getSelection()?.isCollapsed === false
  let drag: { list: Element; start: Touch; direction: number } | undefined
  const rows = new Set<Animation>()
  const clear = () => {
    drag = undefined
    for (const row of rows) row.cancel()
    rows.clear()
  }
  const release = () => {
    if (!drag) return
    if (skip()) return clear()
    drag = undefined
    for (const row of rows) row.reverse()
  }
  const start = (event: TouchEvent) => {
    clear()
    const target = event.target
    if (event.touches.length !== 1 || event.defaultPrevented || skip() || !(target instanceof view.Element))
      return
    const list = target.closest(lists)
    if (!list || target.closest(ignore) || nested(target, list)) return
    const direction = edge(list)
    if (direction) drag = { list, start: event.touches[0], direction }
  }
  const move = (event: TouchEvent) => {
    if (!drag) return
    const { list, start, direction } = drag
    const point = event.touches[0]
    if (event.touches.length !== 1 || point.identifier !== start.identifier) return clear()
    if (skip() || event.defaultPrevented || !list.isConnected) return clear()
    const dx = Math.abs(point.clientX - start.clientX)
    const dy = (point.clientY - start.clientY) * direction
    if (Math.max(dx, Math.abs(dy)) <= 8 && !rows.size) return
    if (dy <= 8 || dx >= dy || edge(list) !== direction) return release()
    if (!rows.size) visibleRows(list, direction, rows)
    const time = 239 * (1 - Math.exp((8 - dy) / 68))
    for (const row of rows) row.currentTime = time
  }
  const controller = new AbortController()
  const options = { passive: true, signal: controller.signal }
  root.addEventListener('touchstart', start, options)
  root.addEventListener('touchmove', move, options)
  root.addEventListener('touchend', release, options)
  root.addEventListener('touchcancel', release, options)
  return () => {
    controller.abort()
    clear()
  }
}
