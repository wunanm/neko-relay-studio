// A private, bidirectional port. No renderer event can name a host operation.
type Frame = {
  cancel?: number
  reply?: number
  id?: number
  method?: string
  args?: unknown[]
  result?: unknown
  error?: { message: string; code?: unknown; status?: unknown }
}
// Both processes share this private transport. Outbound calls use an explicit
// result type when the receiver consumes data, otherwise answers are opaque.
export function rpcPeer<Args extends Record<string, unknown[]>>(
  send: (message: Frame) => void,
  handlers: { [K in keyof Args]: (args: Args[K], signal: AbortSignal) => unknown }
) {
  let sequence = 0,
    closed = false
  const inflight = new Map(),
    running = new Map()
  function call<T = unknown>(method: string, args: unknown[] = [], signal?: AbortSignal) {
    if (closed) return Promise.reject(Error('后台服务已关闭'))
    const id = ++sequence
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted()
      const cancel = () => {
        inflight.delete(id)
        reject(signal?.reason)
        if (!closed) send({ cancel: id })
      }
      signal?.addEventListener('abort', cancel, { once: true })
      const cleanup = () => signal?.removeEventListener('abort', cancel)
      inflight.set(id, { resolve, reject, cleanup })
      try {
        send({ id, method, args })
      } catch (e) {
        cleanup()
        inflight.delete(id)
        reject(e)
      }
    })
  }
  async function receive(message: Frame) {
    if (closed || !message) return
    if (message.cancel) {
      running.get(message.cancel)?.abort()
      return
    }
    if (message.reply) {
      const pending = inflight.get(message.reply)
      if (!pending) return
      inflight.delete(message.reply)
      pending.cleanup()
      if (message.error) pending.reject(Object.assign(Error(message.error.message), message.error))
      else pending.resolve(message.result)
      return
    }
    const { id, method, args } = message
    if (
      typeof id !== 'number' ||
      typeof method !== 'string' ||
      !Number.isSafeInteger(id) ||
      !Array.isArray(args) ||
      running.has(id)
    )
      return
    const controller = new AbortController()
    running.set(id, controller)
    try {
      if (!Object.hasOwn(handlers, method)) throw Error('未知的桌面操作')
      const result = await handlers[method](args as Args[typeof method], controller.signal)
      if (!closed && !controller.signal.aborted) send({ reply: id, result })
    } catch (e) {
      if (!closed && !controller.signal.aborted) {
        const message = e instanceof Error ? e.message : String(e)
        const code = e && typeof e === 'object' && 'code' in e ? e.code : undefined
        const status = e && typeof e === 'object' && 'status' in e ? e.status : undefined
        send({ reply: id, error: { message, code, status } })
      }
    } finally {
      running.delete(id)
    }
  }
  function close() {
    closed = true
    for (const item of inflight.values()) {
      item.cleanup()
      item.reject(Error('后台服务已停止'))
    }
    for (const controller of running.values()) controller.abort()
    inflight.clear()
    running.clear()
  }
  return { call, receive, close }
}
