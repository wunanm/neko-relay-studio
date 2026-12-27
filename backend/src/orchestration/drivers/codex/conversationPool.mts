import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { errorInfo } from '../../../errorInfo.mts'
import { required } from '../../../required.mts'
import { jsonLines } from '../../../streams.mts'

// Login and configuration changes retire the transport. Inspect metadata only.
// The per-turn account and allowance checks in the agent still run on every use.
async function environmentKey() {
  const home = process.env.CODEX_HOME || path.join(homedir(), '.codex')
  const marks = await Promise.all(
    ['auth.json', 'config.toml'].map(async (name) => {
      try {
        const record = await stat(path.join(home, name), { bigint: true })
        return [record.dev, record.ino, record.size, record.mtimeNs].join(':')
      } catch (error) {
        if (errorInfo(error).code !== 'ENOENT') throw error
        return null
      }
    })
  )
  const env = ['PATH', 'OPENAI_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'].map(
    (key) => process.env[key]
  )
  return createHash('sha256')
    .update(JSON.stringify([home, marks, env]))
    .digest('hex')
}

// This is Codex app-server JSON-RPC over stdio. Reuse the process alone.
// Each checkout starts a new ephemeral thread; nothing here stores chat text.
export type CodexTransport = ReturnType<typeof transport>
type Launch = (
  command: string,
  args: string[],
  options: import('node:child_process').SpawnOptions
) => import('node:child_process').ChildProcess
type Entry = { opening: Promise<CodexTransport>; busy?: boolean; timer?: NodeJS.Timeout }
type Frame = { id?: number; method?: string; [field: string]: unknown }
type Socket = {
  child: import('node:child_process').ChildProcess
  command: string
  idle: boolean
  sequence: number
  receive?: (frame: Frame) => void
  fail?: (message: string) => void
}
function transport(workspacePath: string, launch: Launch) {
  let socket: Socket | undefined,
    accountKey: string | undefined,
    catalog: Promise<string | undefined> | undefined,
    disposal: Promise<void> | undefined
  const threads = new Set<string>()
  const controller = new AbortController()
  const ready = () =>
    !!socket?.idle &&
    !socket.child.killed &&
    socket.child.exitCode === null &&
    required(socket.child.stdin, 'socket.child.stdin').writable
  function connect(command: string, args: string[], options: import('node:child_process').SpawnOptions) {
    const warm = ready() && socket?.command === command
    if (!warm) {
      socket?.child.kill()
      const child = launch(command, args, options)
      const current: Socket = {
        command,
        child,
        idle: false,
        sequence: 0,
        receive: undefined,
        fail: undefined,
      }
      socket = current
      required(child.stdout, 'child.stdout')
        .setEncoding('utf8')
        .on(
          'data',
          jsonLines((frame: Frame) => current.receive?.(frame))
        )
      const disconnect = () => {
        if (socket !== current) return
        current.idle = false
        current.fail?.('Codex 连接中断')
      }
      child.once('error', disconnect)
      required(child.stdin, 'child.stdin').on('error', disconnect)
      child.once('close', disconnect)
    }
    const current = socket
    if (!current) throw Error('Codex 进程未就绪')
    current.idle = false
    const offset = current.sequence++ * 10
    return {
      child: current.child,
      warm,
      listen(receive: NonNullable<Socket['receive']>, fail: NonNullable<Socket['fail']>) {
        current.fail = fail
        current.receive = (frame) => {
          if (frame.id != null && !frame.method) {
            if (!Number.isSafeInteger(frame.id) || frame.id <= offset || frame.id > offset + 6) return
            receive({ ...frame, id: frame.id - offset })
          } else receive(frame)
        }
      },
      send(frame: Frame) {
        const obj = frame.method && frame.id != null ? { ...frame, id: frame.id + offset } : frame
        required(current.child.stdin, 'current.child.stdin').write(`${JSON.stringify(obj)}\n`)
      },
      detach(keep: boolean) {
        current.receive = current.fail = undefined
        current.idle = keep
      },
    }
  }
  async function destroy() {
    controller.abort()
    const child = socket?.child
    if (child && !child.killed && child.exitCode === null) {
      required(child.stdin, 'child.stdin').destroy()
      required(child.stdout, 'child.stdout').destroy()
      child.kill()
    }
    await rm(workspacePath, { recursive: true, force: true, maxRetries: 6, retryDelay: 125 }).catch(() => {})
  }
  return {
    workspacePath,
    signal: controller.signal,
    connect,
    catalog: (load: () => Promise<string | undefined>) => (catalog ??= load()),
    rememberThread(id: string) {
      if (typeof id !== 'string' || !id || threads.has(id)) return false
      threads.add(id)
      return true
    },
    accepts(key: string) {
      if (!key) return false
      accountKey ??= key
      return accountKey === key
    },
    reusable: () => ready() && threads.size < 24,
    destroy: () => (disposal ??= destroy()),
  }
}

// One turn per process. A busy scope or a full pool uses the existing fresh
// process path, never a second simultaneous consumer of a stdio connection.
export function codexConversations({
  launch = spawn,
  idleMs = 60000,
  capacity = 3,
}: {
  launch?: Launch
  idleMs?: number
  capacity?: number
} = {}) {
  const slots = new Map<string, Entry>(),
    closing = new Set<Promise<void>>()
  let closed = false,
    generation = 0
  function retire(key: string, entry: Entry) {
    if (slots.get(key) === entry) slots.delete(key)
    clearTimeout(entry.timer)
    const cleanup = entry.opening.then(
      (slot) => slot.destroy(),
      () => {}
    )
    closing.add(cleanup)
    cleanup.finally(() => closing.delete(cleanup))
    return cleanup
  }
  function invalidate() {
    generation++
    for (const [key, entry] of slots) if (!entry.busy) retire(key, entry)
  }
  async function acquire(scope: string, model: string) {
    if (closed) throw Error('Codex 已关闭')
    if (typeof scope !== 'string' || !scope || scope.length > 4096) return
    const revision = generation
    const key = JSON.stringify([revision, scope, model, await environmentKey()])
    if (closed || revision !== generation) throw Error('Codex 设置已变化')
    let entry = slots.get(key)
    if (entry?.busy || (!entry && slots.size >= capacity)) return
    if (!entry) {
      const opening = mkdtemp(path.join(tmpdir(), 'neko-codex-chat-')).then((dir) => transport(dir, launch))
      entry = { opening }
      slots.set(key, entry)
    }
    clearTimeout(entry.timer)
    entry.busy = true
    let slot: CodexTransport
    try {
      slot = await entry.opening
      if (closed || revision !== generation) throw Error('Codex 设置已变化')
    } catch (error) {
      await retire(key, entry)
      throw error
    }
    return {
      slot,
      async release() {
        if (closed || revision !== generation || !slot.reusable()) return retire(key, entry)
        entry.busy = false
        entry.timer = setTimeout(() => retire(key, entry), idleMs)
        entry.timer.unref()
      },
    }
  }
  return {
    acquire,
    invalidate,
    async close() {
      closed = true
      for (const [key, entry] of slots) retire(key, entry)
      await Promise.allSettled(closing)
    },
  }
}
