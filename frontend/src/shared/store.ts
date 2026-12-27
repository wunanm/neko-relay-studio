// No React dependency. A host owns the store and passes subscribe/read to useSyncExternalStore.
export function createStore<State extends object>(initial: State) {
  let current = initial
  const listeners = new Set<() => void>()
  function subscribe(notify: () => void) {
    listeners.add(notify)
    return () => {
      listeners.delete(notify)
    }
  }
  function update(commit: (previous: State) => State) {
    const next = commit(current)
    if (Object.is(current, next)) return
    current = next
    for (const notify of listeners) notify()
  }
  function setter<Key extends keyof State>(key: Key) {
    type Value = State[Key]
    type Change = (previous: Value) => Value
    return (value: Value | Change) =>
      update((previous) => {
        const next = typeof value === 'function' ? (value as Change)(previous[key]) : value
        return Object.is(previous[key], next) ? previous : { ...previous, [key]: next }
      })
  }
  return { read: () => current, subscribe, update, setter }
}
