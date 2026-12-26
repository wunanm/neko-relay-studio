import { createPortal } from 'react-dom'
import { lazy, Suspense, useRef, useState } from 'react'
import { ChartNoAxesColumn, ChevronRight, Puzzle, ShieldCheck, X, MessageSquare } from 'lucide-react'
import { fetchJson } from '../services/api'
import './ExtensionCenter.css'
import { CardMetrics } from './ChatCards'
import type { SkillProjects } from './SkillManager'

const PackageShelf = lazy(() => import('./PackageShelf').then((m) => ({ default: m.PackageShelf })))
const McpPanel = lazy(() => import('./McpPanel').then((m) => ({ default: m.McpPanel })))
const SkillManager = lazy(() => import('./SkillManager').then((m) => ({ default: m.SkillManager })))

type Entry = {
  id: string
  name: string
  description: string
  version: string
  enabled: boolean
  permissions: string[]
  grants: string[]
  actions: string[]
}
type Summary = { total: number; running: number; waiting: number; failed: number }
type Change = { id: string; op: 'enable' | 'disable' | 'grant' | 'revoke'; permission?: string }
const endpoint = '/api/extensions'
const labels = new Map([
  ['tasks.count', '读取本机各阶段任务数量'],
  ['chat.cards', '生成和显示交互卡片'],
])

export function ExtensionCenter(
  props: SkillProjects & {
    compact?: boolean
    launcher?: React.Ref<HTMLButtonElement>
    draft: (text: string) => void
  }
) {
  const [page, setPage] = useState<'builtin' | 'skills' | 'mcp' | 'plugin' | 'acp'>('builtin')
  const skills = page === 'skills'
  const dialog = useRef<HTMLDialogElement>(null)
  const [entries, setEntries] = useState<Entry[]>([])
  const [summary, setSummary] = useState<Summary>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function sync(change?: Change) {
    if (busy) return
    setBusy(true)
    setError('')
    setSummary(undefined)
    try {
      const data = await fetchJson<Entry[]>(
        endpoint,
        change ? { method: 'POST', body: JSON.stringify(change) } : { cache: 'no-store' }
      )
      setEntries(data)
      if (change?.id === 'openui') window.dispatchEvent(new Event('neko:extensions'))
      const overview = data.find((item) => item.id === 'task-overview')
      if (overview?.enabled && overview.grants.includes('tasks.count')) {
        setSummary(
          await fetchJson<Summary>(endpoint, {
            method: 'POST',
            body: JSON.stringify({ id: overview.id, op: 'run', action: 'summary' }),
          })
        )
      }
    } catch (e) {
      setEntries([])
      setError(e instanceof Error && e.message !== 'HTTP 404' ? e.message : '请重新启动 Neko 后端后重试。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button
        type="button"
        ref={props.launcher}
        className={props.compact ? undefined : 'ext-launch'}
        aria-label="扩展中心"
        title="扩展中心"
        disabled={busy}
        onClick={() => {
          dialog.current?.showModal()
          void sync()
        }}
      >
        <Puzzle size={props.compact ? 21 : 16} />
        {props.compact ? '扩展' : '扩展中心'}
        {!props.compact && <ChevronRight size={14} />}
      </button>
      {createPortal(
        <dialog
          className={`ext-dialog${page !== 'builtin' ? ' skills-open' : ''}`}
          ref={dialog}
          aria-labelledby="extension-title"
          onClose={() => {
            setEntries([])
            setSummary(undefined)
            setPage('builtin')
          }}
        >
          <header>
            <h2 id="extension-title">
              <Puzzle size={19} />
              扩展中心
            </h2>
            <button
              type="button"
              className="icon-tiny"
              aria-label="关闭扩展中心"
              onClick={() => dialog.current?.close()}
            >
              <X size={17} />
            </button>
          </header>
          <nav className="ext-tabs" aria-label="扩展分类">
            <button
              type="button"
              aria-pressed={page === 'builtin'}
              onClick={() => {
                setPage('builtin')
                void sync()
              }}
            >
              内置扩展
            </button>
            <button type="button" aria-pressed={page === 'plugin'} onClick={() => setPage('plugin')}>
              插件
            </button>
            <button type="button" aria-pressed={skills} onClick={() => setPage('skills')}>
              技能 Skills
            </button>
            <button type="button" aria-pressed={page === 'mcp'} onClick={() => setPage('mcp')}>
              MCP 服务
            </button>
            <button type="button" aria-pressed={page === 'acp'} onClick={() => setPage('acp')}>
              ACP 成员
            </button>
          </nav>
          <Suspense
            fallback={
              <p aria-live="polite" aria-atomic="true">
                正在加载扩展…
              </p>
            }
          >
            {page === 'plugin' || page === 'acp' ? (
              <PackageShelf
                key={page}
                kind={page}
                draft={(text) => {
                  dialog.current?.close()
                  props.draft(text)
                }}
              />
            ) : page === 'mcp' ? (
              <McpPanel taskId={props.activeId} />
            ) : skills ? (
              <SkillManager {...props} />
            ) : (
              <>
                <p>本机设置对所有项目生效。停用扩展会同时撤销授权。</p>
                {error && <p role="alert">{error}</p>}
                {entries.map((item) => (
                  <article key={item.id} data-extension={item.id}>
                    <div className="ext-line">
                      {item.id === 'openui' ? <MessageSquare size={21} /> : <ChartNoAxesColumn size={21} />}
                      <strong>{item.name}</strong>
                      <small>内置 · v{item.version}</small>
                      <button
                        type="button"
                        className={`btn-orca ${item.enabled ? '' : 'btn-orca-primary'}`}
                        disabled={busy}
                        onClick={() => sync({ id: item.id, op: item.enabled ? 'disable' : 'enable' })}
                      >
                        {item.enabled ? '停用' : '启用'}
                      </button>
                    </div>
                    <p>{item.description}</p>
                    {item.permissions.map((permission) => {
                      const allowed = item.grants.includes(permission)
                      return (
                        <div className="ext-line ext-permission" key={permission}>
                          <ShieldCheck size={16} />
                          <span>{labels.get(permission) ?? permission}</span>
                          {item.enabled ? (
                            <button
                              type="button"
                              className="btn-orca"
                              disabled={busy || !labels.has(permission)}
                              onClick={() =>
                                sync({ id: item.id, op: allowed ? 'revoke' : 'grant', permission })
                              }
                            >
                              {allowed ? '撤销授权' : permission === 'chat.cards' ? '允许交互' : '允许读取'}
                            </button>
                          ) : (
                            <small>未启用</small>
                          )}
                        </div>
                      )
                    })}
                    {item.id === 'openui' && item.enabled && <CardMetrics />}
                    {item.id === 'task-overview' && summary && (
                      <dl aria-label="任务统计" aria-live="polite">
                        {Object.entries({
                          全部: summary.total,
                          执行中: summary.running,
                          待处理: summary.waiting,
                          失败: summary.failed,
                        }).map(([label, value]) => (
                          <div key={label}>
                            <dt>{label}</dt>
                            <dd>{value}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                  </article>
                ))}
                <footer>
                  <button type="button" className="btn-orca" disabled={busy} onClick={() => sync()}>
                    {busy ? '同步中…' : '刷新'}
                  </button>
                </footer>
              </>
            )}
          </Suspense>
        </dialog>,
        document.body
      )}
    </>
  )
}
