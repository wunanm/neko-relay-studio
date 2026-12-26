// One empty, sandboxed CLI per driver pool, never a conversation cache.
// Scope comes from an authenticated direct channel, never from draft content.
type Slot<Result> = {
  scope: string
  model: string
  controller: AbortController
  submitted: boolean
  expires: number
  expiry: NodeJS.Timeout
  send?: (prompt: string) => boolean
  request?: { onDelta?: (event: object) => void; onProviderProgress?: (event: string) => void }
  result?: Promise<Result>
}
export function createStandby<Result>(
  boot: (input: {
    model: string
    signal: AbortSignal
    open: (send: (prompt: string) => boolean) => void
    onDelta: (event: object) => void
    onProviderProgress: (event: string) => void
  }) => Promise<Result> | Result,
  ttlMs = 25000,
  cooldownMs = 4000
) {
  let waiting: Slot<Result> | undefined
  let next = 0
  let closed = false
  function abandon(slot?: Slot<Result>) {
    if (slot && waiting === slot) {
      waiting = undefined
      clearTimeout(slot.expiry)
      slot.controller.abort()
    }
  }
  function prepare(scope: string, model: string) {
    if (closed || !scope || waiting?.scope === scope || Date.now() < next) return false
    next = Date.now() + cooldownMs
    abandon(waiting)
    const controller = new AbortController()
    const slot: Slot<Result> = {
      scope,
      model,
      controller,
      submitted: false,
      expires: Date.now() + ttlMs,
      expiry: setTimeout(() => abandon(slot), ttlMs).unref(),
      send: undefined,
      request: undefined,
      result: undefined,
    }
    waiting = slot
    const start: Parameters<typeof boot>[0] = {
      model,
      signal: controller.signal,
      open(send) {
        if (waiting === slot) slot.send = send
      },
      onDelta(event) {
        if (!slot.submitted) return abandon(slot)
        slot.request?.onDelta?.(event)
      },
      onProviderProgress(event) {
        if (!slot.submitted) return abandon(slot)
        slot.request?.onProviderProgress?.(event)
      },
    }
    slot.result = Promise.resolve()
      .then(() => boot(start))
      .finally(() => {
        clearTimeout(slot.expiry)
        if (waiting === slot) waiting = undefined
      })
    // A failed preflight has no prompt, ledger entry or caller.
    slot.result.catch(() => {})
    return true
  }
  function take(
    scope: string | undefined,
    request: NonNullable<Slot<Result>['request']> & {
      model: string
      signal?: AbortSignal
      handoffPrompt: string
    }
  ) {
    const slot = waiting
    if (!slot || !scope || scope !== slot.scope || request.model !== slot.model) return
    if (!slot.result || !slot.send || request.signal?.aborted || Date.now() >= slot.expires) {
      abandon(slot)
      return
    }
    waiting = undefined
    clearTimeout(slot.expiry)
    slot.request = request
    const abort = () => slot.controller.abort()
    request.signal?.addEventListener('abort', abort, { once: true })
    slot.submitted = true
    try {
      // A false result explicitly proves that no write was attempted.
      if (!slot.send(request.handoffPrompt)) {
        request.signal?.removeEventListener('abort', abort)
        abort()
        return
      }
    } catch {
      // A write with an uncertain outcome must never fall back to another CLI.
      abort()
    }
    request.onProviderProgress?.('warm')
    return slot.result.finally(() => request.signal?.removeEventListener('abort', abort))
  }
  return {
    prepare,
    take,
    invalidate: () => abandon(waiting),
    close() {
      closed = true
      const slot = waiting
      abandon(slot)
      return slot?.result?.catch(() => {})
    },
  }
}
