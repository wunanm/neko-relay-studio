import { randomUUID } from 'node:crypto'
import type { TerminalDirectory } from './terminals.mts'

export type DirectoryReply =
  | string
  | { cwd: string; preview: false }
  | { cwd: string; preview: true; lease: string }

type Resolved = string | { cwd: string; preview: boolean; dispose?: () => Promise<void> }

// A preview owns a closure over the original filesystem identity. Keep it in
// the engine that created it. A private token can only release that preview,
// never an arbitrary path supplied by a renderer or a replacement engine.
export function directoryLeases(resolve: (id: string, call: string) => Promise<Resolved>) {
  const leases = new Map<string, () => Promise<void>>()
  const pending = new Set<Promise<unknown>>()
  let closed = false

  function track<T>(work: Promise<T>) {
    pending.add(work)
    const done = () => pending.delete(work)
    void work.then(done, done)
    return work
  }
  async function open(id: string, call: string, signal: AbortSignal): Promise<DirectoryReply> {
    signal.throwIfAborted()
    if (closed) throw Error('后台服务已关闭')
    const target = await resolve(id, call)
    if (closed || signal.aborted) {
      if (typeof target !== 'string') await target.dispose?.()
      signal.throwIfAborted()
      throw Error('后台服务已关闭')
    }
    if (typeof target === 'string') return target
    if (!target.preview) return { cwd: target.cwd, preview: false }
    if (!target.dispose) throw Error('临时终端目录缺少清理凭据')
    const lease = randomUUID()
    leases.set(lease, target.dispose)
    return { cwd: target.cwd, preview: true, lease }
  }
  function release(lease: string) {
    const dispose = leases.get(lease)
    if (!dispose) return Promise.resolve()
    leases.delete(lease)
    return track(Promise.resolve().then(dispose))
  }
  return {
    open: (id: string, call: string, signal: AbortSignal) => track(open(id, call, signal)),
    release,
    async close() {
      closed = true
      for (const lease of leases.keys()) void release(lease)
      await Promise.allSettled([...pending])
    },
  }
}

// Only the local PTY manager sees this callback. Bind it to the same private
// peer even if the desktop later swaps to another engine.
export function localDirectoryTarget(
  reply: DirectoryReply,
  release: (token: string) => Promise<void>
): TerminalDirectory {
  if (typeof reply === 'string' || !reply.preview) return reply
  let cleanup: Promise<void> | undefined
  return {
    cwd: reply.cwd,
    preview: true,
    dispose() {
      // A closed peer releases its leases during shutdown.
      cleanup ??= release(reply.lease).catch(() => {})
      return cleanup
    },
  }
}
