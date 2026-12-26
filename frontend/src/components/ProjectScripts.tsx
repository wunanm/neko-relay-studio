import { keyedRows } from '../viewValues'
import { useCommittedCallback } from '../services/useCommittedCallback'
import { useState, useEffect, useRef } from 'react'
import { Play, RefreshCw, Server } from 'lucide-react'
import type { ProjectScript, LiveChoice } from '../services/core'
import './ProjectRun.css'

const empty: LiveChoice = {
  web: '',
  api: '',
  route: '/',
  health: '',
  webPort: 0,
  apiPort: 0,
  build: [],
  test: [],
}
const label = (s: ProjectScript) => `${s.dir || '根目录'} · ${s.name}`
function defaults(rows: ProjectScript[]) {
  const services = rows.filter((s) => /^(dev|start|serve|preview)$/.test(s.name))
  const back = (s: ProjectScript) => /(^|\/)(api|server|backend)(\/|$)/i.test(s.dir)
  const front = (s: ProjectScript) => /(^|\/)(web|client|frontend|ui)(\/|$)/i.test(s.dir)
  const web = services.find(front) ?? services.find((s) => !back(s)) ?? services[0]
  const api = services.find((s) => s.dir !== web?.dir && back(s))
  const scripts = (name: string) =>
    rows
      .filter((s) => s.name === name && (!s.dir || s.dir === web?.dir || s.dir === api?.dir))
      .filter((s) => !s.command.includes('no test specified'))
  const pick = (name: string) => {
    const found = scripts(name)
    return (found.some((s) => !s.dir) ? found.filter((s) => !s.dir) : found).map((s) => s.key)
  }
  return { ...empty, web: web?.key ?? '', api: api?.key ?? '', build: pick('build'), test: pick('test') }
}

export function useLiveProject(active: boolean, workspace: string) {
  const [enabled, setEnabled] = useState(false)
  const [rows, setRows] = useState<ProjectScript[]>([])
  const [selection, select] = useState<LiveChoice>(empty)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [show, expand] = useState(false)
  const rev = useRef(0)
  const bridge = window.desktopAPI?.project
  const live = enabled && active
  const patch = (delta: Partial<LiveChoice>) => select((prev) => ({ ...prev, ...delta }))
  async function scan() {
    const current = ++rev.current
    select(empty)
    setRows([])
    fail('')
    setBusy(true)
    try {
      if (!bridge) throw Error('请在 Neko 桌面版使用真实项目验收。')
      const list = (await bridge({ action: 'catalog', root: workspace.trim() })) as ProjectScript[]
      if (current !== rev.current) return
      if (!list.length) throw Error('没有发现 npm 脚本，请核对项目目录和 package.json。')
      setRows(list)
      select(defaults(list))
    } catch (e) {
      if (current === rev.current) fail((e as Error).message)
    } finally {
      if (current === rev.current) setBusy(false)
    }
  }
  const scanEvent = useCommittedCallback(scan)
  useEffect(() => {
    rev.current++
    setBusy(false)
    setRows([])
    select(empty)
    fail('')
    expand(false)
    if (!active) setEnabled(false)
    if (live && workspace.trim()) {
      const t = setTimeout(() => void scanEvent(), 260)
      return () => clearTimeout(t)
    }
  }, [scanEvent, workspace, live, active])
  const resolveProblem = () =>
    selection.web === selection.api
      ? '请选不同的前后端服务。'
      : [selection.route, selection.health || '/'].some((v) => !v.startsWith('/') || v.startsWith('//'))
        ? '请填写 / 开头的站内路径。'
        : [selection.webPort, selection.apiPort].some(
              (n) => n && (!Number.isInteger(n) || n < 1024 || n > 65535)
            )
          ? '固定端口范围为 1024 至 65535。'
          : selection.api && selection.webPort && selection.webPort === selection.apiPort
            ? '服务端口不能重复。'
            : ''
  const problem = !workspace.trim()
    ? '先选择本地工作区。'
    : busy
      ? '正在检测项目脚本…'
      : error || (!rows.length ? '' : !selection.web ? '请选择页面服务。' : resolveProblem())
  function options(field: 'web' | 'api' | 'build' | 'test', title: string) {
    const value = selection[field]
    const choices = rows.filter(
      (r) =>
        show ||
        (Array.isArray(value)
          ? value.includes(r.key) || r.name.startsWith(field)
          : r.key === value || /^(dev|start|serve|preview)$/.test(r.name))
    )
    return (
      <div className="nr-line">
        <span>{title}</span>
        <div>
          {field !== 'web' && (
            <button
              type="button"
              aria-pressed={!value.length}
              onClick={() => patch({ [field]: Array.isArray(value) ? [] : '' })}
            >
              {field === 'api' ? '单服务' : '跳过'}
            </button>
          )}
          {choices.map((row) => {
            const picked = Array.isArray(value) ? value.includes(row.key) : value === row.key
            return (
              <button
                type="button"
                key={row.key}
                aria-pressed={picked}
                title={row.command}
                onClick={() =>
                  patch({
                    [field]: Array.isArray(value)
                      ? picked
                        ? value.filter((k) => k !== row.key)
                        : [...value, row.key]
                      : row.key,
                  })
                }
              >
                {label(row)}
              </button>
            )
          })}
        </div>
      </div>
    )
  }
  const keys = [...selection.build, ...selection.test, selection.api, selection.web].filter(Boolean)
  const panel = active && (
    <section className="nr-setup">
      <label className="core-option">
        <input type="checkbox" checked={live} onChange={(e) => setEnabled(e.target.checked)} />
        <Server size={14} />
        真实项目验收
      </label>
      {!live && <small>检测已有 npm 脚本，启动本机服务并操作真实页面。</small>}
      {live && (
        <>
          <div className="nr-row">
            <strong>项目脚本</strong>
            <button type="button" disabled={!workspace.trim() || busy} onClick={scan}>
              <RefreshCw size={12} />
              重新检测
            </button>
            {!!rows.length && (
              <button type="button" aria-pressed={show} onClick={() => expand(!show)}>
                {show ? '常用脚本' : '全部脚本'}
              </button>
            )}
          </div>
          {!!rows.length && (
            <>
              {options('build', '构建')}
              {options('test', '已有测试')}
              {options('api', '后端服务')}
              {options('web', '页面服务')}
              <div className="nr-grid">
                <label>
                  页面入口
                  <input
                    className="orca-input"
                    value={selection.route}
                    onChange={(e) => patch({ route: e.target.value })}
                  />
                </label>
                {selection.api && (
                  <label>
                    后端健康检查
                    <input
                      className="orca-input"
                      placeholder="可选，如 /health"
                      value={selection.health}
                      onChange={(e) => patch({ health: e.target.value })}
                    />
                  </label>
                )}
              </div>
              <details>
                <summary>端口与环境变量 · 默认自动分配</summary>
                <div className="nr-grid">
                  {(['webPort', 'apiPort'] as const)
                    .filter((k) => selection.api || k === 'webPort')
                    .map((k) => (
                      <label key={k}>
                        {k === 'webPort' ? '页面端口' : '后端端口'}
                        <input
                          type="number"
                          min="0"
                          max="65535"
                          placeholder="自动"
                          className="orca-input"
                          value={selection[k] || ''}
                          onChange={(e) => patch({ [k]: Number(e.target.value) })}
                        />
                      </label>
                    ))}
                </div>
                <small>
                  读取 HOST、PORT 启动，前端可用 VITE_API_URL 或 NEKO_API_URL。端口写死的项目需填对应端口。
                </small>
              </details>
              <details>
                <summary>
                  <Play size={12} /> 查看将要运行的 {keys.length} 项脚本
                </summary>
                {keyedRows(keys).map(({ item: k, rowKey }) => {
                  const r = rows.find((row) => row.key === k)
                  return r && <Script key={rowKey} script={r} />
                })}
              </details>
              <small>
                使用本机 Node.js、npm 和已安装的依赖。确认计划后在临时副本中运行，验收结束后由你核对写入。
              </small>
            </>
          )}
          {problem && (
            <p aria-live="polite" aria-atomic="true">
              {problem}
            </p>
          )}
        </>
      )}
    </section>
  )
  return {
    live,
    choice: live ? selection : undefined,
    panel,
    ready: !live || (!problem && !!selection.web && !!rows.length),
  }
}
export function Script({ script: s }: { script: ProjectScript }) {
  return (
    <div className="nr-script">
      <b>{label(s)}</b>
      <code>{s.command}</code>
      {s.hooks.map((h) => (
        <code key={h}>{h}</code>
      ))}
    </div>
  )
}
