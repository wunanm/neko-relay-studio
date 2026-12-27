import { CorePulse } from '../components/CoreWorkbench'
import { Suspense, lazy, useReducer } from 'react'
import { createPortal } from 'react-dom'
import type { Chat, Materials } from '../channels/useChat'
import type { DrawerTab, Panel } from '../channels/api'
import type { Workspace } from './useWorkspace'
import { CoreDesk } from './TaskViews'
import { renderPaneContent } from './pane'

const WorkspaceTools = lazy(() =>
  import('../channels/WorkspaceTools').then((m) => ({ default: m.WorkspaceTools }))
)
type Props = {
  consult?: { chat: Chat; select: (value?: Materials) => void; portal: HTMLDivElement | null }
  id: string
  tab: DrawerTab
  go: Parameters<Panel>[2]
  discuss: Parameters<Panel>[3]
  target?: Parameters<Panel>[4]
  workspace: Workspace
}

export default function ChatTaskPane({ workspace, id, tab, go, discuss, target, consult }: Props) {
  const { backendOnline, stream, textTasks, syncTextTask, setLeftLaneId } = workspace
  const [, refreshLog] = useReducer((n: number) => n + 1, 0)
  return (
    <CoreDesk
      id={id}
      online={backendOnline}
      stream={stream}
      updatedAt={textTasks.find((task) => task.id === id)?.updatedAt ?? ''}
      onSync={syncTextTask}
      onPreview={() => go('preview')}
      pending={
        consult
          ? (progress) =>
              consult.portal ? (
                createPortal(progress, consult.portal)
              ) : (
                <div className="n-consult-pending">{progress}</div>
              )
          : undefined
      }
      render={(view) => {
        const content = () => {
          const body = renderPaneContent(workspace, tab, null, setLeftLaneId, view, { go, discuss, target })
          if (tab === 'relay' || tab === 'files') return body ?? <span hidden />
          return (
            <div className="n-observation">
              <CorePulse
                view={view}
                showLedger={() => {
                  go('relay')
                  requestAnimationFrame(() => {
                    const link = document.querySelector<HTMLElement>(
                      '.n-workbench .core-desk [data-step="ledger"]'
                    )
                    const panel = link?.querySelector('details')
                    if (panel) panel.open = true
                    link?.focus()
                    link?.scrollIntoView({ block: 'start' })
                  })
                }}
                showLog={() => {
                  view.position.terminal = 'log'
                  view.position.request = (view.position.request ?? 0) + 1
                  if (tab === 'terminal') refreshLog()
                  else go('terminal')
                }}
              />
              <div className="n-observation-body">{body}</div>
            </div>
          )
        }
        if (!consult) return content()
        // One live desk owns writeback choices, approval state and event subscriptions.
        // The conversation and right pane never load separate versions of this job.
        return (
          <>
            <Suspense fallback={<small role="status">正在打开项目工具…</small>}>
              <WorkspaceTools
                chat={consult.chat}
                view={view}
                select={consult.select}
                catalog={workspace.catalog}
              />
            </Suspense>
            {consult.portal &&
              createPortal(<Suspense fallback={<p>正在打开任务…</p>}>{content()}</Suspense>, consult.portal)}
          </>
        )
      }}
    />
  )
}
