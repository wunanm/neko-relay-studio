import { useCallback, useLayoutEffect, useRef } from 'react'
// Keep subscriptions stable while callbacks read only the last committed render.
export function useCommittedCallback<Args extends unknown[], Result>(callback: (...args: Args) => Result) {
  const latest = useRef(callback)
  useLayoutEffect(() => {
    latest.current = callback
  }, [callback])
  return useCallback((...args: Args) => latest.current(...args), [])
}
