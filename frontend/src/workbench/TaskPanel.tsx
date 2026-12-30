import '../styles/dialogs.css'
import { Columns2, PanelLeft, Plus } from 'lucide-react'
import React from 'react'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { NekoEmpty, SceneContext } from '../components/NekoIcons'
import { sceneFor } from '../components/SceneGallery'
import { keyedRows } from '../viewValues'
import { AdvancedTaskButton, CoreDesk } from './TaskViews'
import type { Workspace } from './useWorkspace'
import { WorkspaceLayout } from './WorkspaceLayout'
export function TaskPanel({ workspace }: { workspace: Workspace }) {
  const {
    backendOnline,
    stream,
    syncTextTask,
    setModalOpen,
    newTask,
    setPluginDraft,
    collapsed,
    collapse,
    splitOpen,
    setSplitOpen,
    leftTab,
    setLeftTab,
    rightTab,
    setRightTab,
    scenes,
    selected,
    activeTask,
    activeText,
    activeChip,
  } = workspace
  return (
    <div className="orca-main" style={{ zIndex: 2 }}>
      {selected && (
        <header className="orca-header">
          <div className="header-left">
            <button
              type="button"
              className="icon-tiny"
              aria-label="切换侧栏"
              title="切换侧栏 Ctrl+B"
              onClick={() => collapse(!collapsed)}
            >
              <PanelLeft size={16} />
            </button>
            {collapsed && (
              <>
                <button type="button" className="icon-tiny" aria-label="新建任务" onClick={newTask}>
                  <Plus size={16} />
                </button>
                <AdvancedTaskButton workspace={workspace} />
              </>
            )}
            <strong className="header-task-title" title={selected.title}>
              {selected.title}
            </strong>
            {activeChip && (
              <span className={`neko-chip ${activeChip.cls}`}>
                {activeChip.pulse && <i className="neko-dot neko-pulse" />}
                {activeChip.text}
              </span>
            )}
          </div>

          {(activeTask || activeText) && (
            <div className="header-controls">
              {activeTask?.legacyArchive && (
                <button
                  type="button"
                  className="btn-orca"
                  title="原历史只读，新草稿不会自动执行"
                  onClick={() => {
                    setPluginDraft(activeTask.command)
                    setModalOpen(true)
                  }}
                >
                  从原需求新建
                </button>
              )}
              {activeText && (
                <button
                  type="button"
                  className={`btn-orca ${splitOpen ? 'btn-orca-teal' : 'btn-orca-ghost'}`}
                  data-core-split={activeText ? 'true' : undefined}
                  aria-pressed={splitOpen}
                  onClick={() => {
                    if (!splitOpen && leftTab === rightTab) setRightTab(leftTab === 'diff' ? 'chat' : 'diff')
                    setSplitOpen(!splitOpen)
                  }}
                  title="开启/关闭左右双栏分屏"
                >
                  <Columns2 size={13} /> 分屏
                </button>
              )}
            </div>
          )}
        </header>
      )}
      {activeText ? (
        <ErrorBoundary>
          <React.Suspense
            fallback={
              <p aria-live="polite" aria-atomic="true">
                正在加载任务…
              </p>
            }
          >
            <CoreDesk
              key={activeText.id}
              id={activeText.id}
              online={backendOnline}
              stream={stream}
              updatedAt={activeText.updatedAt}
              onSync={syncTextTask}
              render={(view) => <WorkspaceLayout workspace={workspace} view={view} />}
              onPreview={() => (splitOpen ? setRightTab('preview') : setLeftTab('preview'))}
            />
          </React.Suspense>
        </ErrorBoundary>
      ) : activeTask ? (
        <section className="legacy-history">
          <h2>{activeTask.title}</h2>
          <small>历史任务 · 只读</small>
          <pre>{activeTask.command}</pre>
          {keyedRows(activeTask.timeline).map(({ item: entry, rowKey }) => (
            <p key={rowKey}>
              <strong>{entry.title}</strong> {entry.detail}
            </p>
          ))}
        </section>
      ) : (
        <SceneContext.Provider value={sceneFor(scenes.choice)}>
          <NekoEmpty
            scene="welcome"
            title="今天想和 Neko 一起做什么？"
            description="在接入中心验证成员，新建任务时可查看当前可用的助手。"
          >
            <button type="button" className="btn-orca btn-neko" onClick={newTask}>
              <Plus size={13} /> 新建任务
            </button>
          </NekoEmpty>
        </SceneContext.Provider>
      )}
    </div>
  )
}
