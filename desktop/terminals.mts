import { childEnv } from '../backend/src/runtimeSafety.mjs'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import path from 'node:path'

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
  seq: number
  tail: string
  shell: string
  cwd: string
  exitCode?: number
}
export function terminals(
  directory: (id: string, callId: string) => Promise<TerminalDirectory> | TerminalDirectory,
  notify: (event: unknown) => void
) {
  const sessions = new Map(),
    opening = new Map()
  const size = (n: number | undefined, fallback: number) =>
    n !== undefined && Number.isInteger(n) ? Math.min(500, Math.max(2, n)) : fallback
  function stop(key: string) {
    opening.delete(key)
    const item = sessions.get(key)
    sessions.delete(key)
    if (item?.live) item.pty.kill()
    void item?.dispose?.()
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
  }: {
    op: string
    id: string
    slot?: unknown
    cols?: number
    rows?: number
    data?: string
    callId?: string
    sessionId?: string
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
        void dispose?.()
        return null
      }
      opening.delete(key)
      try {
        if (!cwd || !path.isAbsolute(cwd) || !existsSync(cwd)) throw Error('工作区目录不存在')
        function applySSessionsSize() {
          const stale = [...sessions].find(([, item]) => !item.live)
          if (!stale) throw Error('已有 24 个活动终端，请先关闭不再使用的终端。')
          stop(stale[0])
        }
        if (!s && sessions.size >= 24) {
          applySSessionsSize()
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
        function resolvePty() {
          return windows
            ? ['-NoLogo', '-NoProfile']
            : shell === '/bin/bash'
              ? ['--noprofile', '--norc']
              : shell === '/bin/zsh'
                ? ['-f']
                : []
        }
        const pty = require('node-pty').spawn(shell, resolvePty(), {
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
        s = {
          pty,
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
        sessions.set(key, s)
        pty.onData((chunk: string) => {
          if (sessions.get(key) !== s) return
          s.tail.append(chunk)
          notify({ id, slot, sessionId: s.sessionId, seq: ++s.seq, chunk })
        })
        pty.onExit(({ exitCode }: { exitCode: number }) => {
          // Dispose even when the pane has already switched to a new shell.
          pty._agent?._conoutSocketWorker?.dispose()
          if (sessions.get(key) !== s) return
          s.live = false
          s.exitCode = exitCode
          notify({ id, slot, sessionId: s.sessionId, seq: ++s.seq, exitCode })
        })
      } catch (e) {
        void dispose?.()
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
        seq: s.seq,
        tail: s.tail.snapshot(),
        shell: s.shell,
        cwd: s.cwd,
        exitCode: s.exitCode,
      }
    function handleWrite() {
      if (typeof data !== 'string' || data.length > 1024 * 1024) throw Error('请分段粘贴终端输入。')
      s.pty.write(data)
    }
    if (s.live && op === 'write') {
      handleWrite()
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
