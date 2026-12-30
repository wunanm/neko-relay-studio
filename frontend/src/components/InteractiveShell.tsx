import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { Terminal } from '@xterm/xterm'
import { CircleStop, FolderOpen, Play, Square } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLayoutOnChange } from '../useOnChange'
import { ensureValue } from '../viewValues'
import { ask } from './interaction'
import '@xterm/xterm/css/xterm.css'

export function InteractiveShell({
  id,
  cwd,
  slot = 0,
  targets,
  completed,
}: {
  id: string
  cwd: string
  slot?: number
  targets: { id: string; label: string }[]
  completed: boolean
}) {
  const host = useRef<HTMLDivElement>(null)
  const current = useRef<string>()
  const [selected, select] = useState('')
  const [login, setLogin] = useState(false)
  const [target, setTarget] = useState({ cwd, callId: '', preview: false })
  const [busy, setBusy] = useState(true)
  const [error, report] = useState('')
  const [running, setRunning] = useState(false)
  const [exit, finished] = useState<number>()
  const [shell, setShell] = useState('PowerShell')
  const applySnapshot =
    useRef<
      (
        snapshot: ShellEvent & {
          shell: string
          tail: string
          cwd: string
          callId: string
          preview: boolean
          login: boolean
        }
      ) => void
    >()
  const [finding, showFind] = useState(false)
  const [query, type] = useState('')
  const [hits, count] = useState('')
  const search = useRef<SearchAddon>()
  const input = useRef<HTMLInputElement>(null)
  const terminal = useRef<Terminal>()
  const fitter = useRef<FitAddon>()
  // Resize before the first keystroke so a late fit cannot clear a new selection.
  useLayoutOnChange(
    [finding],
    useCallback(() => {
      if (host.current?.clientWidth) fitter.current?.fit()
    }, [])
  )
  const api = window.desktopAPI
  useEffect(() => {
    const api = window.desktopAPI
    if (!api?.terminal || !api.onTerminal || !host.current) return
    const sessionApi = api.terminal
    const term = new Terminal({
      fontFamily: 'Consolas, "Microsoft YaHei UI", monospace',
      fontSize: 13,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 50000,
      theme: { background: '#0f0d14', foreground: '#ede8f4', cursor: '#dbb2ff' },
    })
    const fit = new FitAddon()
    fitter.current = fit
    term.loadAddon(fit)
    term.open(ensureValue(host.current, 'host.current'))
    const finder = new SearchAddon()
    search.current = finder
    term.loadAddon(finder)
    finder.onDidChangeResults(({ resultIndex, resultCount }) => count(`${resultIndex + 1} / ${resultCount}`))
    terminal.current = term
    let active = true,
      seq = -1,
      ready = false,
      token: string | undefined
    if (typeof WebGL2RenderingContext !== 'undefined')
      void import('@xterm/addon-webgl')
        .then(({ WebglAddon }) => {
          if (!active) return
          const renderer = new WebglAddon()
          renderer.onContextLoss(() => {
            renderer.dispose()
            if (active) term.refresh(0, term.rows - 1)
          })
          try {
            term.loadAddon(renderer)
          } catch {
            renderer.dispose()
          }
        })
        .catch(() => {
          /* keep the default renderer */
        })
    const queue: ShellEvent[] = []
    function render(event: ShellEvent) {
      if (
        (ready && event.sessionId !== token) ||
        event.id !== id ||
        (event.slot ?? 0) !== slot ||
        event.seq <= seq
      )
        return
      if (!ready) {
        queue.push(event)
        return
      }
      seq = event.seq
      if (event.chunk) term.write(event.chunk)
      if (event.exitCode != null) {
        finished(event.exitCode)
        setRunning(false)
      }
    }
    const off = api.onTerminal(render)
    let fitFrame = 0
    const observer = new ResizeObserver(() => {
      if (fitFrame) return
      fitFrame = requestAnimationFrame(() => {
        fitFrame = 0
        if (active && host.current?.clientWidth) fit.fit()
      })
    })
    observer.observe(ensureValue(host.current, 'host.current'))
    const send = (op: string, extra = {}) =>
      sessionApi({ op, id, slot, sessionId: token, ...extra }).catch((e) => {
        if (active) report(e.message)
      })
    term.onResize(({ cols, rows }) => {
      if (ready) void send('resize', { cols, rows })
    })
    term.onData((data) => {
      if (ready) void send('write', { data })
    })
    term.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keydown' && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        showFind(true)
        requestAnimationFrame(() => input.current?.select())
        return false
      }
      if (
        e.type === 'keydown' &&
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'c' &&
        term.hasSelection()
      ) {
        void navigator.clipboard.writeText(term.getSelection())
        return false
      }
      return true
    })
    fit.fit()
    applySnapshot.current = (snapshot) => {
      if (!active) return
      if (ready) {
        term.reset()
        search.current?.clearDecorations()
        type('')
        count('')
      }
      setBusy(false)
      token = current.current = snapshot.sessionId
      setTarget({ callId: snapshot.callId, cwd: snapshot.cwd, preview: snapshot.preview })
      select(snapshot.callId)
      setShell(snapshot.shell)
      setLogin(snapshot.login)
      setRunning(snapshot.exitCode == null)
      finished(snapshot.exitCode)
      ready = true
      seq = snapshot.seq
      term.write(snapshot.tail)
      queue.splice(0).forEach(render)
      void send('resize', { cols: term.cols, rows: term.rows })
      term.focus()
    }
    void send('start', { cols: term.cols, rows: term.rows }).then((snapshot) => {
      if (!active) return
      if (snapshot) applySnapshot.current?.(snapshot)
      else setBusy(false)
    })
    return () => {
      active = false
      applySnapshot.current = undefined
      off()
      observer.disconnect()
      cancelAnimationFrame(fitFrame)
      term.dispose()
      fitter.current = undefined
      terminal.current = undefined
      search.current = undefined
    }
  }, [id, slot])
  async function stop(again = false) {
    await api?.terminal?.({ id, slot, op: 'stop', sessionId: current.current })
    current.current = undefined
    setRunning(false)
    finished(undefined)
    report('')
    if (again) await switchWorkspace(selected)
  }
  async function switchWorkspace(callId: string, useProfile = login) {
    setBusy(true)
    report('')
    try {
      const snapshot = await api?.terminal?.({
        id,
        slot,
        op: 'switch',
        callId,
        sessionId: current.current,
        login: useProfile,
      })
      if (!snapshot) throw Error('会话已变化，请重开终端')
      const latest = await api?.terminal?.({ op: 'attach', id, slot, sessionId: snapshot.sessionId })
      if (!latest) throw Error('会话已变化，请重开终端')
      applySnapshot.current?.(latest)
    } catch (e) {
      report(e instanceof Error ? e.message : '切换失败')
      setBusy(false)
    }
  }
  function find(value: string, back = false) {
    type(value)
    const addon = search.current
    if (!addon) return
    if (!value) {
      addon.clearDecorations()
      count('')
      return
    }
    const options = {
      decorations: {
        matchBackground: '#674f91',
        activeMatchBackground: '#916037',
        matchOverviewRuler: '#bf99eb',
        activeMatchColorOverviewRuler: '#ffbf60',
      },
    }
    if (!addon[back ? 'findPrevious' : 'findNext'](value, options)) count('未找到')
  }
  function closeFind() {
    showFind(false)
    find('')
    terminal.current?.focus()
  }
  if (!api?.terminal || !api.onTerminal)
    return (
      <p aria-live="polite" aria-atomic="true">
        请在桌面端打开交互终端。
      </p>
    )
  return (
    <div className="ct-shell">
      {finding && (
        <div className="ct-toolbar">
          <input
            ref={input}
            type="search"
            placeholder="当前缓冲区 · 最多回滚 50,000 行"
            aria-label="搜索终端"
            className="orca-input"
            value={query}
            onChange={(e) => find(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') find(query, e.shiftKey)
              if (e.key === 'Escape') closeFind()
            }}
          />
          <small aria-live="polite" aria-atomic="true">
            {hits}
          </small>
          <button type="button" className="btn-orca" onClick={() => find(query, true)}>
            上一个
          </button>
          <button type="button" className="btn-orca" onClick={() => find(query)}>
            下一个
          </button>
          <button type="button" className="btn-orca" onClick={closeFind}>
            关闭
          </button>
        </div>
      )}
      {!!targets.length && (
        <div className="ct-directory">
          <FolderOpen size={15} aria-hidden="true" />
          <select
            aria-label={`终端 ${slot + 1} 工作区`}
            value={selected}
            disabled={busy}
            onChange={(e) => select(e.target.value)}
          >
            <option value="">项目目录</option>
            <optgroup label={completed ? '成员工作区 · 旧版本使用副本' : '已保存的检查点 · 隔离副本'}>
              {targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </optgroup>
          </select>
          {selected !== target.callId ? (
            <button
              type="button"
              disabled={busy}
              className="btn-orca"
              onClick={() => void switchWorkspace(selected)}
            >
              {running ? '切换并重启' : '打开'}
            </button>
          ) : (
            <span>
              {busy
                ? '连接中'
                : !running
                  ? '已停止'
                  : target.preview
                    ? '临时副本'
                    : target.callId
                      ? '成员目录'
                      : '项目目录'}
            </span>
          )}
        </div>
      )}
      {!!target.preview && running && <div className="ct-temp">独立检查点副本 · 切换或结束会话时清除</div>}
      <div className="ct-toolbar">
        <select
          aria-label="终端启动环境"
          className="btn-orca"
          value={login ? 'profile' : 'clean'}
          disabled={busy}
          onChange={async (event) => {
            const enable = event.target.value === 'profile'
            if (
              !(await ask(
                (enable ? '重启终端并加载用户配置？' : '重启终端并使用纯净环境？') +
                  '将结束当前终端中的程序。登录 Shell 会运行本机的个人启动脚本。'
              ))
            )
              return
            await switchWorkspace(target.callId, enable)
          }}
        >
          <option value="clean">纯净环境</option>
          <option value="profile">登录 Shell</option>
        </select>
        <small title={target.cwd}>
          终端 {slot + 1} · {shell} · {target.cwd}
        </small>
        <button
          type="button"
          className="btn-orca"
          title="Ctrl+F"
          onClick={() => {
            showFind(true)
            requestAnimationFrame(() => input.current?.focus())
          }}
        >
          搜索
        </button>
        {running ? (
          <>
            <button
              type="button"
              className="btn-orca"
              onClick={() => {
                void ensureValue(
                  api.terminal,
                  'api.terminal'
                )({ id, slot, sessionId: current.current, op: 'write', data: '\x03' })
                terminal.current?.focus()
              }}
            >
              <CircleStop size={14} />
              中断
            </button>
            <button type="button" disabled={busy} className="btn-orca" onClick={() => void stop()}>
              <Square size={13} />
              结束会话
            </button>
          </>
        ) : (
          <>
            <span>{busy ? '准备中' : exit != null ? `退出码 ${exit}` : '未运行'}</span>
            <button type="button" disabled={busy} className="btn-orca" onClick={() => void stop(true)}>
              <Play size={13} />
              启动
            </button>
          </>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="ct-pty" ref={host} />
    </div>
  )
}
