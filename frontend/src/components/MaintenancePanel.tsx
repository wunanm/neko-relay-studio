import { Archive, ArrowDownToLine } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DesktopReplies } from '../../../packages/protocol/ipc.mts'
import { appEvents } from '../services/appEvents'
import { useCommittedCallback } from '../services/useCommittedCallback'
import { DialogHeader } from '../shared/DialogHeader'
import { DialogShell } from '../shared/DialogShell'
import { ErrorBoundary } from './ErrorBoundary'
import './MaintenancePanel.css'

type Status = DesktopReplies['maintenance']
type Backup = Status['backups'][number]
const MaintenanceDetails = lazy(() => import('./MaintenanceDetails'))

export function MaintenancePanel() {
  const api = window.desktopAPI?.maintenance
  const [visible, show] = useState(false)
  const [data, update] = useState<Status>(),
    [busy, lock] = useState(''),
    [error, fail] = useState('')
  const [backup, select] = useState<Backup>(),
    [tab, page] = useState<'version' | 'data'>(),
    [url, setUrl] = useState('')
  const active = useRef(false)
  async function run(action: string, extra: Record<string, unknown> = {}) {
    if (!api || active.current) return
    active.current = true
    lock(action)
    fail('')
    try {
      const next = await api({ action, ...extra })
      update(next)
      if (action === 'import') select(next.selected)
      if (action === 'backup') select(undefined)
      if (action === 'feed') setUrl('')
    } catch (e) {
      fail((e as Error).message.replace(/^.*?Error: /, ''))
    } finally {
      lock('')
      active.current = false
    }
  }
  function open(section: 'version' | 'data') {
    page(section)
    select(undefined)
    show(true)
    void run('status')
  }
  const openEvent = useCommittedCallback(open)
  useEffect(() => {
    if (!api) return
    let alive = true,
      revision = 0
    const refresh = () => {
      const request = revision
      if (!active.current)
        void api({ action: 'status' })
          .then((next) => {
            if (alive && request === revision && !active.current) update(next)
          })
          .catch(() => {})
    }
    const migrate = () => openEvent('data')
    const unsubscribe = appEvents.migrate.subscribe(migrate)
    refresh()
    const off = window.desktopAPI?.onMaintenanceChanged?.((next) => {
      revision++
      if (alive && !active.current) update(next)
    })
    return () => {
      alive = false
      off?.()
      unsubscribe()
    }
  }, [openEvent, api])
  if (!api) return null
  return (
    <>
      <button
        type="button"
        title="版本与数据"
        aria-label="版本与数据"
        className={`mt-launch${data?.candidate ? ' ready' : ''}`}
        onClick={() => open('version')}
      >
        <ArrowDownToLine size={14} />
        <span>
          {data?.candidate ? `可安装 v${data.candidate}` : data ? `v${data.version}` : '版本与数据'}
        </span>
      </button>
      {tab &&
        createPortal(
          <DialogShell
            className="ext-dialog mt"
            shown={visible}
            aria-label="版本与数据"
            onDismiss={() => show(false)}
            dismissOnBackdrop
          >
            <DialogHeader closeLabel="关闭版本面板" onClose={() => show(false)}>
              <Archive size={19} />
              版本与数据
            </DialogHeader>
            <nav className="ext-tabs">
              <button type="button" aria-pressed={tab === 'version'} onClick={() => page('version')}>
                版本更新
              </button>
              <button type="button" aria-pressed={tab === 'data'} onClick={() => page('data')}>
                备份与迁移
              </button>
            </nav>
            {error && <p role="alert">{error}</p>}
            {data && (
              <ErrorBoundary>
                <Suspense fallback={<p role="status">正在载入版本与数据…</p>}>
                  <MaintenanceDetails
                    data={data}
                    tab={tab}
                    busy={busy}
                    run={run}
                    backup={backup}
                    select={select}
                    url={url}
                    setUrl={setUrl}
                  />
                </Suspense>
              </ErrorBoundary>
            )}
          </DialogShell>,
          document.body
        )}
    </>
  )
}
