import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { IPty } from 'node-pty'
import { childEnv } from '../backend/src/runtimeSafety.mts'

const require = createRequire(import.meta.url)

// Reattach is bounded separately from the live xterm line buffer. Avoid
// copying megabytes of history for each small chunk in a long command.
export class TerminalTail {
  readonly limit: number
  chunks: string[] = []
  length = 0
  start = 0
  constructor(limit = 4 * 1024 * 1024) {
    this.limit = limit
  }
  append(value: string) {
    if (!value) return
    if (value.length > this.limit) value = value.slice(-this.limit)
    const last = this.chunks.length - 1
    if (last >= this.start && this.chunks[last].length + value.length < 8192) this.chunks[last] += value
    else this.chunks.push(value)
    this.length += value.length
    while (this.length > this.limit) {
      const extra = this.length - this.limit,
        old = this.chunks[this.start]
      if (old.length <= extra) {
        this.length -= old.length
        this.chunks[this.start++] = ''
      } else {
        this.chunks[this.start] = old.slice(extra)
        this.length -= extra
      }
    }
    if (this.start > 1024) {
      this.chunks = this.chunks.slice(this.start)
      this.start = 0
    }
  }
  snapshot() {
    return this.chunks.slice(this.start).join('')
  }
}

// PTYs are only available to the owning desktop renderer, never to a web task or a model.
export type TerminalDirectory = string | { cwd?: string; dispose?: () => Promise<void>; preview?: boolean }
type TerminalSession = {
  id: string
  slot: number
  sessionId: string
  callId: string
  preview: boolean
  login: boolean
  seq: number
  tail: string
  shell: string
  cwd: string
  exitCode?: number
}
type LiveTerminal = Omit<TerminalSession, 'tail' | 'id' | 'slot'> & {
  tail: TerminalTail
  pty: IPty
  live: boolean
  dispose?: () => Promise<void>
}
export function shellArguments(shell: string, windows: boolean, login: boolean) {
  if (login) return windows ? ['-NoLogo'] : ['-l']
  if (windows) return ['-NoLogo', '-NoProfile']
  if (shell === '/bin/bash') return ['--noprofile', '--norc']
  if (shell === '/bin/zsh') return ['-f']
  return []
}
function releaseDirectory(dispose?: () => Promise<void>) {
  if (dispose)
    void Promise.resolve()
      .then(dispose)
      .catch(() => console.warn('终端临时目录稍后清理。'))
}
function disposeConsole(pty: IPty & { _agent?: { _conoutSocketWorker?: { dispose(): void } } }) {
  try {
    pty._agent?._conoutSocketWorker?.dispose()
  } catch {
    /* The PTY may already have disposed it. */
  }
}
export function terminals(
  directory: (id: string, callId: string) => Promise<TerminalDirectory> | TerminalDirectory,
  notify: (event: unknown) => void
) {
  const sessions = new Map<string, LiveTerminal>(),
    opening = new Map<string, Promise<TerminalDirectory>>()
  const size = (n: number | undefined, fallback: number) =>
    n !== undefined && Number.isInteger(n) ? Math.min(500, Math.max(2, n)) : fallback
  function stop(key: string) {
    opening.delete(key)
    const item = sessions.get(key)
    sessions.delete(key)
    try {
      if (item?.live) item.pty.kill()
    } catch {
      console.warn('终端进程已离开。')
    } finally {
      releaseDirectory(item?.dispose)
    }
  }

  async function invoke({
    op,
    id,
    slot = 0,
    cols,
    rows,
    data,
    callId = '',
    sessionId,
    login = false,
  }: {
    op: string
    id: string
    slot?: unknown
    cols?: number
    rows?: number
    data?: string
    callId?: string
    sessionId?: string
    login?: boolean
  }): Promise<TerminalSession | null | undefined> {
    if (typeof id !== 'string' || !id) throw Error('请选择任务')
    if (typeof slot !== 'number' || !Number.isInteger(slot) || slot < 0 || slot > 5)
      throw Error('终端编号无效')
    // Resolve the project only by its trusted task id. A pane never supplies a cwd.
    const key = JSON.stringify([id, slot])
    let s = sessions.get(key)
    if (sessionId && s?.sessionId !== sessionId) return null
    if (op === 'stop') {
      stop(key)
      return
    }
    async function openSession() {
      if (typeof callId !== 'string' || (callId && !/^[-\w]{1,160}$/.test(callId)))
        throw Error('无效的终端目标')
      async function applyOpening() {
        if (op === 'switch') throw Error('正在打开终端，请稍候')
        await opening.get(key)
        return invoke({ op: 'attach', id, slot })
      }
      if (opening.has(key)) {
        return await applyOpening()
      }
      const request = Promise.resolve().then(() => directory(id, callId))
      opening.set(key, request)
      let target: string | { cwd?: string; dispose?: () => Promise<void>; preview?: boolean }
      try {
        target = await request
      } catch (error) {
        if (opening.get(key) === request) opening.delete(key)
        throw error
      }
      function resolveCwdDisposePreview() {
        return typeof target === 'string' ? { cwd: target } : (target ?? {})
      }
      const { cwd, dispose, preview = false } = resolveCwdDisposePreview()
      if (opening.get(key) !== request) {
        releaseDirectory(dispose)
        return null
      }
      opening.delete(key)
      try {
        if (!cwd || !path.isAbsolute(cwd) || !existsSync(cwd)) throw Error('工作区目录不存在')
        function evictInactiveSession() {
          const stale = [...sessions].find(([, item]) => !item.live)
          if (!stale) throw Error('已有 24 个活动终端，请先关闭不再使用的终端。')
          stop(stale[0])
        }
        if (!s && sessions.size >= 24) {
          evictInactiveSession()
        }
        const windows = process.platform === 'win32'
        function resolveShell() {
          return windows
            ? [
                path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell/7/pwsh.exe'),
                path.join(
                  process.env.SystemRoot || 'C:\\Windows',
                  'System32/WindowsPowerShell/v1.0/powershell.exe'
                ),
              ].find(existsSync)
            : ['/bin/bash', '/bin/zsh', '/bin/sh'].find(existsSync)
        }
        const shell = resolveShell()
        if (!shell) throw Error('未找到本机可用的 Shell')
        const env = childEnv('SHELL', 'TERM_PROGRAM')
        const pty: IPty = require('node-pty').spawn(shell, shellArguments(shell, windows, login), {
          name: 'xterm-256color',
          cols: size(cols, 90),
          rows: size(rows, 25),
          cwd,
          env,
          useConpty: windows,
        })
        // Resolve and spawn before replacing a working pane. Old output, input
        // and resize events cannot be delivered to the new shell.
        stop(key)
        const created: LiveTerminal = {
          pty,
          login,
          live: true,
          seq: 0,
          tail: new TerminalTail(),
          cwd,
          dispose,
          preview,
          callId,
          sessionId: randomUUID(),
          shell: path.basename(shell),
        }
        s = created
        sessions.set(key, created)
        pty.onData((chunk: string) => {
          if (sessions.get(key) !== created) return
          created.tail.append(chunk)
          notify({ id, slot, sessionId: created.sessionId, seq: ++created.seq, chunk })
        })
        pty.onExit(({ exitCode }: { exitCode: number }) => {
          // Dispose even when the pane has already switched to a new shell.
          disposeConsole(pty)
          if (sessions.get(key) !== created) return
          created.live = false
          created.exitCode = exitCode
          notify({ id, slot, sessionId: created.sessionId, seq: ++created.seq, exitCode })
        })
      } catch (e) {
        releaseDirectory(dispose)
        throw e
      }
    }
    if (op === 'switch' || (op === 'start' && !s)) {
      const opened = await openSession()
      if (opened !== undefined) return opened
    }
    if (!s) return null
    if (op === 'attach' || op === 'start' || op === 'switch')
      return {
        id,
        slot,
        sessionId: s.sessionId,
        callId: s.callId,
        preview: s.preview,
        login: s.login,
        seq: s.seq,
        tail: s.tail.snapshot(),
        shell: s.shell,
        cwd: s.cwd,
        exitCode: s.exitCode,
      }
    function handleWrite(pty: IPty) {
      if (typeof data !== 'string' || data.length > 1024 * 1024) throw Error('请分段粘贴终端输入。')
      pty.write(data)
    }
    if (s.live && op === 'write') {
      handleWrite(s.pty)
    }
    if (s.live && op === 'resize') s.pty.resize(size(cols, 90), size(rows, 25))
  }
  return {
    invoke,
    close() {
      opening.clear()
      for (const id of sessions.keys()) stop(id)
    },
  }
}
