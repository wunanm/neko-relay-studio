import { uiPreferences } from '../services/uiPreferences'
import { ensureValue } from '../viewValues'
import { ErrorBoundary } from '../components/ErrorBoundary'
import type { CoreView } from '../components/CoreDesk'
import { CorePulse, discussionTask } from '../components/CoreWorkbench'
import { sceneFor } from '../components/SceneGallery'
import {
  MessageSquare,
  PanelRight,
  FileDiff,
  FolderTree,
  Globe,
  Terminal as TerminalIcon,
} from 'lucide-react'
import { SceneContext } from '../components/NekoIcons'
import { NekoRail } from '../components/NekoRail'

import React from 'react'
import type { Workspace, PaneTab } from './useWorkspace'
import { renderPaneContent } from './pane'
export function WorkspaceLayout({ workspace, view }: { workspace: Workspace; view: CoreView }) {
  const {
    health,
    backendOnline,
    isDesktopApp,
    linkConversation,
    setInbox,
    rail,
    showRail,
    splitOpen,
    leftTab,
    setLeftTab,
    rightTab,
    setRightTab,
    leftLaneId,
    setLeftLaneId,
    rightLaneId,
    setRightLaneId,
    scenes,
    activeTask,
    activeText,
    taskComments,
  } = workspace
  const [ratio, resize] = React.useState(() =>
    Math.min(68, Math.max(32, Number(uiPreferences.getItem('neko:split')) || 50))
  )
  React.useEffect(() => {
    const timer = setTimeout(() => uiPreferences.setItem('neko:split', String(ratio)), 160)
    return () => clearTimeout(timer)
  }, [ratio])
  const renderTabButtons = (active: PaneTab, onSelect: (t: PaneTab) => void) => {
    const diffBadge = taskComments.length > 0 ? taskComments.length : activeTask?.artifacts?.length || 0
    return (
      <div className="pane-tabs">
        <button
          type="button"
          aria-pressed={active === 'relay'}
          className={active === 'relay' ? 'is-active' : ''}
          onClick={() => onSelect('relay')}
        >
          <span aria-hidden="true" style={{ color: active === 'relay' ? 'var(--pink)' : undefined }}>
            ✦
          </span>{' '}
          {activeText ? '进度' : '编排'}
        </button>
        <button
          type="button"
          aria-pressed={active === 'chat'}
          className={active === 'chat' ? 'is-active' : ''}
          onClick={() => onSelect('chat')}
        >
          <MessageSquare size={13} /> {activeText && isDesktopApp ? '项目咨询' : '对话'}
        </button>
        <button
          type="button"
          aria-pressed={active === 'diff'}
          className={active === 'diff' ? 'is-active' : ''}
          onClick={() => onSelect('diff')}
        >
          <FileDiff size={13} /> Diff
          {diffBadge > 0 && <em className="tiny-badge">{diffBadge}</em>}
        </button>
        <button
          type="button"
          aria-pressed={active === 'terminal'}
          className={active === 'terminal' ? 'is-active' : ''}
          onClick={() => onSelect('terminal')}
        >
          <TerminalIcon size={13} /> 终端
        </button>
        <button
          type="button"
          aria-pressed={active === 'files'}
          className={active === 'files' ? 'is-active' : ''}
          onClick={() => onSelect('files')}
        >
          <FolderTree size={13} /> 文件
        </button>
        <button
          type="button"
          aria-pressed={active === 'preview'}
          className={active === 'preview' ? 'is-active' : ''}
          onClick={() => onSelect('preview')}
        >
          <Globe size={13} /> 预览
        </button>
        {activeText && !health?.worker && !isDesktopApp && (
          <button
            type="button"
            onClick={() => {
              linkConversation(activeText.id)
              setInbox(true)
            }}
          >
            回到会话
          </button>
        )}
      </div>
    )
  }
  const hideRail = splitOpen || (!!view && !rail && ['relay', 'terminal', 'diff'].includes(leftTab))
  const choose = (side: 'left' | 'right', tab: PaneTab) => {
    const left = side === 'left'
    if (view && splitOpen && tab === (left ? rightTab : leftTab)) {
      ;(left ? setRightTab : setLeftTab)(left ? leftTab : rightTab)
    }
    ;(left ? setLeftTab : setRightTab)(tab)
  }
  return (
    <>
      {view && (
        <CorePulse
          view={view}
          showLedger={() => {
            if (leftTab !== 'relay' && (!splitOpen || rightTab !== 'relay')) choose('left', 'relay')
            requestAnimationFrame(() => {
              const el = document.querySelector<HTMLElement>('.core-desk [data-step="ledger"]')
              const panel = el?.querySelector('details')
              if (panel) panel.open = true
              el?.focus()
              el?.scrollIntoView({ block: 'start' })
            })
          }}
          showLog={() => {
            view.position.terminal = 'log'
            view.position.request = (view.position.request ?? 0) + 1
            if (leftTab !== 'terminal') choose(splitOpen ? 'right' : 'left', 'terminal')
          }}
        />
      )}
      {!splitOpen && (
        <div className="pane-tabbar">
          {renderTabButtons(leftTab, (tab) => choose('left', tab))}
          {view && ['relay', 'terminal', 'diff'].includes(leftTab) && (
            <button
              type="button"
              aria-label="团队侧栏"
              aria-pressed={rail}
              title="团队侧栏"
              className="lb-rail"
              onClick={() => showRail((v) => !v)}
            >
              <PanelRight size={15} />
            </button>
          )}
        </div>
      )}
      {/* 主体：单屏带右侧 292px 双姝状态栏，双屏自动收起右侧栏让出全宽 */}
      <div className={`neko-workspace-shell ${hideRail ? 'no-rail' : ''}`}>
        <div
          style={splitOpen ? { gridTemplateColumns: `${ratio}fr 6px ${100 - ratio}fr` } : undefined}
          className={`panes-grid ${splitOpen ? 'is-split' : 'is-single'}`}
        >
          <div className="orca-pane">
            {splitOpen && (
              <div className="pane-tabbar">{renderTabButtons(leftTab, (tab) => choose('left', tab))}</div>
            )}
            <div className="pane-body">
              <SceneContext.Provider value={sceneFor(scenes.choice, activeTask, leftLaneId)}>
                <ErrorBoundary>
                  <React.Suspense
                    fallback={
                      <p aria-live="polite" aria-atomic="true">
                        正在加载面板…
                      </p>
                    }
                  >
                    {renderPaneContent(workspace, leftTab, leftLaneId, setLeftLaneId, view)}
                  </React.Suspense>
                </ErrorBoundary>
              </SceneContext.Provider>
            </div>
          </div>

          {splitOpen && (
            <hr
              tabIndex={0}
              aria-label="调整分屏比例"
              aria-orientation="vertical"
              aria-valuemin={32}
              aria-valuemax={68}
              aria-valuenow={Math.round(ratio)}
              className="split-grip"
              onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  const r = ensureValue(
                    e.currentTarget.parentElement,
                    'e.currentTarget.parentEl'
                  ).getBoundingClientRect()
                  resize(Math.max(32, Math.min(68, (100 * (e.clientX - r.left)) / r.width)))
                }
              }}
              onDoubleClick={() => resize(50)}
              onKeyDown={(e) => {
                if (['ArrowLeft', 'ArrowRight'].includes(e.key))
                  resize(Math.max(32, Math.min(68, ratio + (e.key === 'ArrowLeft' ? -2 : 2))))
              }}
            />
          )}
          {splitOpen && (
            <div className="orca-pane border-l">
              <div className="pane-tabbar right-tabs">
                <select
                  aria-label="右侧面板"
                  className="slim-select compact-tabs"
                  value={rightTab}
                  onChange={(e) => choose('right', e.target.value as PaneTab)}
                >
                  {Object.entries({
                    relay: view ? '✦ 进度' : '✦ 编排',

                    chat: '💬 对话',
                    diff: '± Diff',
                    terminal: '›_ 终端',
                    files: '▤ 文件',
                    preview: '◎ 预览',
                  }).map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
                {renderTabButtons(rightTab, (tab) => choose('right', tab))}
              </div>
              <div className="pane-body">
                <SceneContext.Provider value={sceneFor(scenes.choice, activeTask, rightLaneId)}>
                  <ErrorBoundary>
                    <React.Suspense
                      fallback={
                        <p aria-live="polite" aria-atomic="true">
                          正在加载面板…
                        </p>
                      }
                    >
                      {renderPaneContent(workspace, rightTab, rightLaneId, setRightLaneId, view)}
                    </React.Suspense>
                  </ErrorBoundary>
                </SceneContext.Provider>
              </div>
            </div>
          )}
        </div>

        {!hideRail && (view || activeTask) && (
          <NekoRail
            task={view ? discussionTask(view.task) : ensureValue(activeTask, 'activeTask')}
            coreTask={view?.task}
            backendOnline={backendOnline}
          />
        )}
      </div>
    </>
  )
}
