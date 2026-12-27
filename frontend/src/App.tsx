import { RecycleDialog } from './channels/RecycleBin'
import { ErrorBoundary } from './components/ErrorBoundary'

import { ArrowLeft } from 'lucide-react'
import React from 'react'
import './choices.css'
import './WorkspaceFlow.css'
import { useWorkspace } from './workbench/useWorkspace'
import { WorkspaceServices } from './workbench/WorkspaceServices'
const ProjectView = React.lazy(() => import('./workbench/ProjectView'))
const ChatTaskPane = React.lazy(() => import('./workbench/ChatTaskPane'))
const MaintenancePanel = React.lazy(() =>
  import('./components/MaintenancePanel').then((m) => ({ default: m.MaintenancePanel }))
)
const PhoneLink = React.lazy(() => import('./components/PhoneLink').then((m) => ({ default: m.PhoneLink })))
const NewCommandModal = React.lazy(() =>
  import('./components/NewCommandModal').then((m) => ({ default: m.NewCommandModal }))
)
// Fetch the inbox while the desktop reads preferences, without mounting it
// early or preloading it for the standalone project view.
const loadInbox = () => import('./channels/AppShell')
if (window.desktopAPI?.isDesktop) void loadInbox().catch(() => {})
const AppShell = React.lazy(loadInbox)
export const App: React.FC = () => {
  const workspace = useWorkspace()
  const {
    worker,
    textTasks,
    backendOnline,
    isDesktopApp,
    refreshTextTasks,
    registerCreatedTask,
    linkedTask,
    linkConversation,
    phoneScope,
    setPhoneScope,
    inbox,
    setInbox,
    setSelectedId,
    modalOpen,
    setModalOpen,
    startGroup,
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
            style={
              {
                WebkitAppRegion: 'no-drag',
                cursor: 'pointer',
                color: 'var(--lav)',
                border: '1px solid var(--line-strong)',
                fontSize: 12,
              } as React.CSSProperties
            }
            onClick={() => {
              linkConversation(activeText?.id)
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
            <PhoneLink scope={inbox ? phoneScope : { task: activeText }} />
            <MaintenancePanel />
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
      {!worker && inbox && (
        <ErrorBoundary dismiss={() => setInbox(false)}>
          <React.Suspense fallback={<p>正在打开消息…</p>}>
            <AppShell
              onPhoneScope={window.desktopAPI?.phone ? setPhoneScope : undefined}
              progressPanel={(id, tab, go, discuss) => (
                <ChatTaskPane key={id} id={id} workspace={workspace} tab={tab} go={go} discuss={discuss} />
              )}
              bin={bin}
              library={rows}
              services={<WorkspaceServices workspace={workspace} compact />}
              startGroup={startGroup}
              history={textTasks.filter((t) => !bin.removed.has(t.id))}
              linkedTask={linkedTask}
              online={backendOnline}
              visible={inbox}
              created={(created) => {
                registerCreatedTask(created)
                setSelectedId(created.id)
                revealTask()
                setLeftTab('relay')
                setSplitOpen(false)
              }}
              desk={(id, tab = 'relay') => {
                if (id) {
                  setSelectedId(id)
                  revealTask()
                  setLeftTab(tab)
                  setSplitOpen(false)
                  void refreshTextTasks()
                }
                linkConversation(undefined)
                setInbox(false)
              }}
            />
          </React.Suspense>
        </ErrorBoundary>
      )}
      <RecycleDialog bin={bin} />
      {(worker || !inbox) && (
        <React.Suspense fallback={<p>正在打开项目…</p>}>
          <ProjectView workspace={workspace} />
        </React.Suspense>
      )}
      {renderTaskEditor()}
    </div>
  )
}
