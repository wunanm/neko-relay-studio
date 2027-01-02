import { ArrowLeft, Palette } from 'lucide-react'
import React from 'react'
import { RecycleDialog } from './channels/RecycleBin'
import { ErrorBoundary } from './components/ErrorBoundary'
import './choices.css'
import './WorkspaceFlow.css'
// Shared controls also appear before the optional workbench loads. Preserve their cascade.
import './components/TerminalHistory.css'
import './components/Watch.css'
import './components/CoreWorkbench.css'
import './components/TaskStudio.css'
import { useWorkspace } from './workbench/useWorkspace'
import { WorkspaceServices } from './workbench/WorkspaceServices'

const WorkerShell = React.lazy(() => import('./workbench/WorkerShell'))
const Appearance = React.lazy(() => import('./components/Appearance'))
const ChatTaskPane = React.lazy(() => import('./workbench/ChatTaskPane'))
const MaintenancePanel = React.lazy(() =>
  import('./components/MaintenancePanel').then((m) => ({ default: m.MaintenancePanel }))
)
const PhoneLink = React.lazy(() => import('./components/PhoneLink').then((m) => ({ default: m.PhoneLink })))
const NewCommandModal = React.lazy(() =>
  import('./components/NewCommandModal').then((m) => ({ default: m.NewCommandModal }))
)
export const loadInbox = () => import('./channels/AppShell')
const LazyInbox = React.lazy(loadInbox)
export type InboxShell = Awaited<ReturnType<typeof loadInbox>>['default']
export const App: React.FC<{ initialInbox?: InboxShell }> = ({ initialInbox }) => {
  const AppShell = initialInbox ?? LazyInbox
  const [lookOpen, setLookOpen] = React.useState(false)
  const workspace = useWorkspace()
  const {
    worker,
    textTasks,
    backendOnline,
    isDesktopApp,
    registerCreatedTask,
    linkConversation,
    phoneScope,
    setPhoneScope,
    inbox,
    setInbox,
    setSelectedId,
    modalOpen,
    setModalOpen,
    starter,
    setStarter,
    pluginDraft,
    setPluginDraft,
    project,
    bin,
    rows,
    setSplitOpen,
    setLeftTab,
    selected,
    activeText,
    openCreatedTask,
    revealTask,
  } = workspace
  const returnLabel = activeText ? '回到会话' : '返回消息'
  const renderDesktopTitlebar = () => (
    <div className="desktop-titlebar">
      <div className="desktop-titlebar-brand">
        <img src="/sprites/star-gem.webp" alt="Logo" className="tiny-gem" />
        <span>neko</span>
        {!inbox && !worker && (
          <button
            type="button"
            className={activeText ? 'desktop-tag crew-tab' : 'desktop-tag'}
            aria-label={returnLabel}
            title={returnLabel}
            onClick={() => {
              linkConversation(undefined)
              setInbox(true)
            }}
          >
            <ArrowLeft size={15} aria-hidden="true" />
            <span>{returnLabel}</span>
          </button>
        )}
        <span className="crumb">{inbox ? '消息' : selected && project(selected.workspacePath)}</span>
      </div>
      {window.desktopAPI && (
        <ErrorBoundary>
          <React.Suspense fallback={null}>
            <PhoneLink
              scope={worker ? { task: activeText } : workspace.activeTask && !inbox ? undefined : phoneScope}
            />
            <MaintenancePanel />
            <button
              type="button"
              className="look-open"
              aria-label="外观设置"
              title="外观设置"
              aria-haspopup="dialog"
              onClick={() => setLookOpen(true)}
            >
              <Palette size={15} aria-hidden="true" />
              <span>外观</span>
            </button>
          </React.Suspense>
        </ErrorBoundary>
      )}
    </div>
  )
  const renderTaskEditor = () => (
    <>
      {modalOpen !== undefined && (
        <ErrorBoundary dismiss={() => setModalOpen(undefined)}>
          <React.Suspense
            fallback={
              <p aria-live="polite" aria-atomic="true">
                正在加载新建任务…
              </p>
            }
          >
            <NewCommandModal
              open={modalOpen}
              pluginDraft={pluginDraft}
              firstMember={starter?.id}
              firstPage={starter?.page}
              initialWorkspace={selected?.workspacePath}
              worker={worker}
              backendOnline={backendOnline}
              onClose={() => {
                setModalOpen(false)
                setPluginDraft('')
                setStarter(undefined)
              }}
              onTextCreated={openCreatedTask}
            />
          </React.Suspense>
        </ErrorBoundary>
      )}
    </>
  )
  return (
    <div className={`orca-app-root ${isDesktopApp ? 'is-desktop' : ''}`}>
      {isDesktopApp && renderDesktopTitlebar()}
      {lookOpen && (
        <ErrorBoundary dismiss={() => setLookOpen(false)}>
          <React.Suspense fallback={null}>
            <Appearance close={() => setLookOpen(false)} />
          </React.Suspense>
        </ErrorBoundary>
      )}
      {!worker && (
        <ErrorBoundary>
          <React.Suspense fallback={<p>正在打开消息…</p>}>
            <AppShell
              onPhoneScope={window.desktopAPI?.phone ? setPhoneScope : undefined}
              progressPanel={(id, tab, go, discuss, target) => (
                <ChatTaskPane
                  key={id}
                  id={id}
                  workspace={workspace}
                  tab={tab}
                  go={go}
                  discuss={discuss}
                  target={target}
                />
              )}
              bin={bin}
              library={rows}
              services={<WorkspaceServices workspace={workspace} compact />}
              workspace={workspace}
              history={textTasks.filter((t) => !bin.removed.has(t.id))}
              online={backendOnline}
              created={(created) => {
                registerCreatedTask(created)
                setSelectedId(created.id)
                revealTask()
                setLeftTab('relay')
                setSplitOpen(false)
              }}
            />
          </React.Suspense>
        </ErrorBoundary>
      )}
      <RecycleDialog bin={bin} />
      {worker && (
        <React.Suspense fallback={<p>正在打开项目…</p>}>
          <WorkerShell workspace={workspace} />
        </React.Suspense>
      )}
      {renderTaskEditor()}
    </div>
  )
}
