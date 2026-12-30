import { ChartNoAxesColumn, ChevronRight, MessageSquare, Puzzle, ShieldCheck } from 'lucide-react'
import { lazy, Suspense, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { rpc } from '../services/api'
import { appEvents } from '../services/appEvents'
import { DialogHeader } from '../shared/DialogHeader'
import { DialogShell } from '../shared/DialogShell'
import './ExtensionCenter.css'
import type { SkillProjects } from './SkillManager'

const CardMetrics = lazy(() => import('./ChatCards').then((m) => ({ default: m.CardMetrics })))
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
  const [visible, show] = useState(false)
  const generation = useRef(0)
  function dismiss() {
    generation.current++
    show(false)
    setEntries([])
    setSummary(undefined)
    setPage('builtin')
    setError('')
  }
  const [entries, setEntries] = useState<Entry[]>([])
  const [summary, setSummary] = useState<Summary>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function sync(change?: Change) {
    if (busy) return
    const current = ++generation.current
    setBusy(true)
    setError('')
    setSummary(undefined)
    try {
      const data = change
        ? await rpc.call('extension', { body: change })
        : await rpc.call('extensions', { cache: 'no-store' })
      if (change?.id === 'openui') appEvents.extensions.emit()
      if (current !== generation.current) return
      setEntries(data)
      const overview = data.find((item) => item.id === 'task-overview')
      if (overview?.enabled && overview.grants.includes('tasks.count')) {
        const result = await rpc.call('overview', { body: { id: overview.id, op: 'run', action: 'summary' } })
        if (current === generation.current) setSummary(result)
      }
    } catch (e) {
      if (current !== generation.current) return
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
          show(true)
          void sync()
        }}
      >
        <Puzzle size={props.compact ? 21 : 16} />
        {props.compact ? '扩展' : '扩展中心'}
        {!props.compact && <ChevronRight size={14} />}
      </button>
      {createPortal(
        <DialogShell
          shown={visible}
          className={`ext-dialog${page !== 'builtin' ? ' skills-open' : ''}`}
          aria-labelledby="extension-title"
          onDismiss={dismiss}
        >
          <DialogHeader titleId="extension-title" closeLabel="关闭扩展中心" onClose={dismiss}>
            <Puzzle size={19} />
            扩展中心
          </DialogHeader>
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
                  dismiss()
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
        </DialogShell>,
        document.body
      )}
    </>
  )
}
