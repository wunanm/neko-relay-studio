// Fail at the invariant boundary instead of passing undefined to a desktop API.
export function ensureValue<T>(value: T | null | undefined, field: string): T {
  if (value == null) throw Error(`缺少 ${field}，请刷新后重试。`)
  return value
}

// Use data identity and disambiguate repetitions within that identity only.
// Moving a different row must not remount the current input.
export function keyedRows<T>(items: readonly T[], identify: (item: T) => unknown = (item) => item) {
  const occurrences = new Map<string, number>()
  return items.map((item) => {
    const identity = JSON.stringify(identify(item))
    const count = occurrences.get(identity) ?? 0
    occurrences.set(identity, count + 1)
    return { item, rowKey: `${identity}:${count}` }
  })
}

export function focusOnOpen(element: HTMLElement | null) {
  if (!element) return
  const active = document.activeElement
  if (
    !active ||
    active === document.body ||
    element.closest('dialog,[role="dialog"]') ||
    active.matches('button')
  )
    element.focus({ preventScroll: true })
}
