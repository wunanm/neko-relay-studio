import * as z from 'zod/v4/mini'

export type ErrorSpec = readonly [code?: string, message?: string, status?: number]
type Schema<T> = z.ZodMiniType<T> | (() => z.ZodMiniType<T>)

export function once<T>(build: () => T) {
  let value: T | undefined
  return () => (value ??= build())
}

// The host, engine and client all import the protocol. Route lookup only needs
// method and path. Build each parser at first use, keeping request and response
// independent (a failed request doesn't need a response parser).
function wire<T>(source: Schema<T>) {
  return once(() => {
    const schema = typeof source === 'function' ? source() : source
    // Validate without normalising. Preserve extension fields, legacy wire
    // order and the original object bound to user consent.
    return z.custom<T>((value) => schema.safeParse(value).success)
  })
}

const empty = z.undefined()
function route<const M extends 'GET' | 'POST', const P extends string, I, O>(
  method: M,
  path: P,
  request: Schema<I>,
  response: Schema<O>,
  error: ErrorSpec
) {
  const input = wire(request)
  const output = wire(response)
  return {
    method,
    path,
    get request() {
      return input()
    },
    get response() {
      return output()
    },
    error,
  } as const
}
export function get<const P extends string, O>(path: P, response: Schema<O>) {
  return route('GET', path, empty, response, [])
}
export function post<const P extends string, I, O>(
  path: P,
  request: Schema<I>,
  response: Schema<O>,
  error: ErrorSpec = []
) {
  return route('POST', path, request, response, error)
}
export function queryRoute<const P extends string, I, O>(path: P, request: Schema<I>, response: Schema<O>) {
  return route('GET', path, request, response, [])
}
