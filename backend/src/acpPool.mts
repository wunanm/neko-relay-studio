import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { type AcpProgram, type AcpRequest, acpConnection, acpFailure, type TurnReply } from './acpSession.mjs'

type Program = AcpProgram | { prepare: (cwd: string) => Promise<AcpProgram> }
// Generic extensions are pinned to a single task. Native drivers can supply
// an account-bound process key and a stricter per-conversation session scope.
// A concurrent turn never waits behind, or multiplexes with, another request.
export function acpPool({
  idleMs = 600000,
  capacity = 4,
  enabled = process.env.NEKO_ACP_REUSE !== '0',
  rss = () => process.memoryUsage().rss,
} = {}) {
  type Lease = {
    row: object
    taskId: string
    rpc: ReturnType<typeof acpConnection>
    base: string
    workspace: string
    timer?: NodeJS.Timeout
    done: Promise<void>
  }
  const idle = new Set<Lease>(),
    live = new Set<Lease>(),
    legacy = new WeakSet()
  let closed = false,
    pressure: NodeJS.Timeout | undefined
  function trim() {
    // Set insertion order reflects idle age. Busy connections are never evicted.
    const limit = rss() > 380 * 1024 * 1024 ? Math.min(capacity, 2) : capacity
    while (idle.size > limit) {
      const oldest = idle.values().next().value
      if (!oldest) break
      void discard(oldest)
    }
    if (idle.size > 2) pressure ??= setInterval(trim, 15000).unref()
    else {
      clearInterval(pressure)
      pressure = undefined
    }
  }
  async function create(row: object, taskId: string, program: Program) {
    const base = await mkdtemp(path.join(os.tmpdir(), 'neko-acp-host-'))
    try {
      if (closed) throw Error('ACP 已关闭。')
      const prepared = 'prepare' in program ? await program.prepare(base) : program
      if (closed) throw Error('ACP 已关闭。')
      const workspace = ('prepare' in program && prepared.workspace) || base
      const rpc = acpConnection(prepared, workspace)
      const lease: Lease = { base, workspace, row, taskId, rpc, done: Promise.resolve() }
      live.add(lease)
      lease.done = rpc.exited.then(async () => {
        clearTimeout(lease.timer)
        idle.delete(lease)
        await rm(base, { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
        live.delete(lease)
      })
      return lease
    } catch (error) {
      await rm(base, { force: true, recursive: true, maxRetries: 4 }).catch(() => {})
      throw Object.assign(acpFailure(error).error, { submitted: false })
    }
  }
  function discard(lease: Lease) {
    clearTimeout(lease.timer)
    idle.delete(lease)
    void lease.rpc.close()
    return lease.done
  }
  function take(row: object, taskId: string) {
    for (const lease of idle) {
      if (lease.row !== row || lease.taskId !== taskId) continue
      clearTimeout(lease.timer)
      idle.delete(lease)
      if (lease.rpc.usable()) return lease
      void discard(lease)
    }
  }
  function release(lease: Lease) {
    if (closed || capacity <= 0 || !lease.rpc.usable() || legacy.has(lease.row)) return discard(lease)
    idle.add(lease)
    lease.timer = setTimeout(() => void discard(lease), idleMs)
    lease.timer.unref()
    trim()
  }
  async function run(
    row: object,
    taskId: string | undefined,
    program: Program,
    request: AcpRequest
  ): Promise<TurnReply> {
    const reusable = enabled && !request.probe && !!taskId && !legacy.has(row)
    request.signal.throwIfAborted()
    const old = reusable && take(row, taskId)
    const lease = old || (await create(row, taskId ?? '', program))
    let workspacePath: string | undefined,
      accepted = false
    try {
      workspacePath = request.profile ? lease.workspace : await mkdtemp(path.join(lease.base, 'turn-'))
      const result = await lease.rpc.turn({ ...request, workspacePath })
      accepted = true
      return result
    } catch (error) {
      const { submitted, code } = acpFailure(error)
      // A CLI that cannot create a fresh second session gets one fresh process,
      // but only if no prompt has been submitted and no cancellation occurred.
      if (
        old &&
        !request.profile &&
        submitted === false &&
        !closed &&
        !request.signal.aborted &&
        ['ACP_RECYCLED_SESSION', 'ACP_RPC_ERROR', 'ACP_DISCONNECTED', 'ACP_PROTOCOL_ERROR'].includes(
          code ?? ''
        )
      ) {
        legacy.add(row)
        return run(row, taskId, program, request)
      }
      throw error
    } finally {
      if (accepted && reusable) {
        try {
          if (workspacePath && !request.profile)
            await rm(workspacePath, { recursive: true, force: true, maxRetries: 3 })
          await release(lease)
        } catch {
          await discard(lease)
        }
      } else await discard(lease)
    }
  }
  return {
    run,
    async warm(
      row: object,
      key: string,
      program: Program,
      profile: NonNullable<AcpRequest['profile']>,
      signal: AbortSignal
    ) {
      if (closed || !enabled || !key || capacity <= 0 || legacy.has(row)) return false
      // Do not replace a valid transcript just to preconfigure an empty session.
      for (const lease of live) if (lease.row === row && lease.taskId === key) return false
      await run(row, key, program, { profile, signal, prewarm: true })
      return true
    },
    retain(allowed: (row: object) => boolean) {
      for (const lease of live) if (!allowed(lease.row)) void discard(lease)
    },
    close() {
      closed = true
      clearInterval(pressure)
      return Promise.allSettled([...live].map(discard))
    },
  }
}
