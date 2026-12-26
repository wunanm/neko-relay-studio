import { type EffectCallback, useEffect, useLayoutEffect, useRef } from 'react'

// A reset or refresh can be driven by a revision the callback never reads.
// Compare the explicit triggers against the last commit. Callback captures
// remain independently checked by React's useCallback dependency rule.
function useCommittedKeys<T extends readonly unknown[]>(values: T): T {
  const previous = useRef(values)
  const last = previous.current
  const keys =
    values.length === last.length && values.every((value, index) => Object.is(value, last[index]))
      ? last
      : values
  useLayoutEffect(() => {
    previous.current = keys
  }, [keys])
  return keys
}

type Observer<T extends readonly unknown[]> = (keys: T) => ReturnType<EffectCallback>
export function useOnChange<T extends readonly unknown[]>(values: T, onChange: Observer<T>) {
  const keys = useCommittedKeys(values)
  useEffect(() => onChange(keys), [onChange, keys])
}
export function useLayoutOnChange<T extends readonly unknown[]>(values: T, onChange: Observer<T>) {
  const keys = useCommittedKeys(values)
  useLayoutEffect(() => onChange(keys), [onChange, keys])
}
