import React from 'react'
import type { OpenPane, PaneTarget } from '../channels/api'
import type { CoreView } from '../components/CoreDesk'
import { CoreTerminal, discussionTask } from '../components/CoreWorkbench'
import { sendPick } from '../components/RichInput'
import { relayApi } from '../services/api'
import { presentFiles } from '../services/core'
import type { PaneTab, Workspace } from './useWorkspace'

const WorkspaceChannel = React.lazy(() => import('../channels/WorkspaceChannel'))
const DiffPane = React.lazy(() => import('../components/DiffPane').then((m) => ({ default: m.DiffPane })))
const PreviewPane = React.lazy(() =>
  import('../components/PreviewPane').then((m) => ({ default: m.PreviewPane }))
)
export function renderPaneContent(
  workspace: Workspace,
  tab: PaneTab,
  laneId: string | null,
  setLaneId: (id: string | null) => void,
  view?: CoreView,
  drawer?: { go: OpenPane; target?: PaneTarget; discuss: (text: string, image?: string) => void }
) {
  const {
    backendOnline,
    linkConversation,
    setInbox,
    fileTarget,
    focusFile,
    splitOpen,
    setSplitOpen,
    setLeftTab,
    setRightTab,
    setLeftLaneId,
    setRightLaneId,
    commentsByTask,
    setCommentsByTask,
    openCreatedTask,
    openCoreDiff,
  } = workspace
  if (view && tab === 'relay')
    return view.progress((who, step, file, attempt) => {
      const go = drawer?.go ?? (splitOpen && setLaneId === setLeftLaneId ? setRightTab : setLeftTab)
      view.selectMember(who)
      if (file) {
        if (drawer) return drawer.go('diff', file, attempt)
        focusFile({ task: view.task.id, lane: null, path: file, attemptId: attempt })
        go('diff')
      } else {
        view.position.terminal = 'watch'
        view.position.focus = who
        view.position.step = step
        view.position.request = (view.position.request ?? 0) + 1
        go('terminal')
      }
    })
  if (view && tab === 'terminal')
    return (
      <CoreTerminal
        key={view.position.request}
        view={view}
        online={backendOnline}
        openDiff={drawer ? (path, attemptId) => drawer.go('diff', path, attemptId) : openCoreDiff}
        openFile={(path) => (drawer ? drawer.go('files', path) : openCoreDiff(path, undefined, 'files'))}
        openEvidence={() => {
          if (drawer) {
            drawer.go('relay')
            return
          }
          ;(setLaneId === setRightLaneId ? setRightTab : setLeftTab)('relay')
          requestAnimationFrame(() =>
            document.querySelector('.core-captures')?.scrollIntoView({ block: 'center' })
          )
        }}
      />
    )
  if (!view) return null
  const activeTask = discussionTask(view.task)
  laneId = null
  const lanes = activeTask.lanes || []
  if (tab === 'chat')
    return (
      <WorkspaceChannel
        key={view.task.id}
        view={view}
        online={backendOnline}
        removed={workspace.bin.removed}
        catalog={workspace.catalog}
        switchTask={(id) => {
          if (id === view.task.id) return
          workspace.revealTask()
          workspace.setSelectedId(id)
          if (!workspace.rows.some((task) => task.id === id)) void workspace.refreshTextTasks()
        }}
        go={(tab) => (setLaneId === setRightLaneId ? setRightTab : setLeftTab)(tab)}
        openList={() => {
          linkConversation(view.task.id)
          setInbox(true)
        }}
        created={openCreatedTask}
      />
    )
  const applyTabDiff = () => {
    return (
      <DiffPane
        key={JSON.stringify([activeTask.id, laneId])}
        updatedAt={activeTask.updatedAt}
        coreTask={view?.task}
        writeback={view?.writeback}
        mergeActions={drawer && backendOnline && view.observation === 'live' ? view.mergeActions : undefined}
        coreMember={drawer && !drawer.target?.attemptId ? '' : view?.member}
        review={
          drawer &&
          view.task.orchestration.project &&
          view.task.orchestration.status === 'awaiting_merge_approval'
            ? () => {
                drawer.go('relay')
                requestAnimationFrame(() => {
                  const desk = document.querySelector<HTMLElement>('.n-workbench .core-desk')
                  if (desk?.dataset.task !== view.task.id) return
                  const actions = desk.querySelector<HTMLElement>('[data-step="actions"]')
                  actions?.focus({ preventScroll: true })
                  actions?.scrollIntoView({ block: 'nearest' })
                })
              }
            : undefined
        }
        onDiscuss={
          drawer
            ? drawer.discuss
            : view
              ? (text) => {
                  sendPick(activeTask.id, text)
                  if (!splitOpen || setLaneId === setRightLaneId) setLeftTab('chat')
                  else setRightTab('chat')
                }
              : undefined
        }
        target={
          drawer
            ? drawer.target
            : fileTarget?.task === activeTask.id && fileTarget.lane === laneId
              ? fileTarget
              : undefined
        }
        stage={
          view && activeTask.stage !== 'APPROVED'
            ? 'CORE'
            : activeTask.team && activeTask.stage === 'IN_REVIEW'
              ? 'TEAM_REVIEW'
              : activeTask.stage
        }
        taskId={activeTask.id}
        backendOnline={backendOnline}
        lanes={lanes}
        selectedLaneId={laneId}
        onSelectLane={setLaneId}
        comments={commentsByTask[activeTask.id] ?? []}
        onAddComment={(c) =>
          setCommentsByTask((prev) => ({
            ...prev,
            [activeTask.id]: [...(prev[activeTask.id] || []), c],
          }))
        }
        onRemoveComment={(cid) =>
          setCommentsByTask((prev) => ({
            ...prev,
            [activeTask.id]: (prev[activeTask.id] || []).filter((x) => x.id !== cid),
          }))
        }
      />
    )
  }
  if (tab === 'diff') {
    return applyTabDiff()
  }

  const applyTabFiles = () => {
    return (
      <PreviewPane
        mode="files"
        taskFiles={
          view?.task.orchestration.project ? presentFiles(view.task.orchestration.documents) : undefined
        }
        delivered={view?.task.orchestration.status === 'completed'}
        focusPath={view && fileTarget?.task === activeTask.id ? fileTarget.path : undefined}
        key={JSON.stringify([activeTask.id, laneId])}
        taskId={activeTask.id}
        backendOnline={backendOnline}
        lanes={lanes}
        selectedLaneId={laneId}
        onSelectLane={setLaneId}
        artifacts={activeTask.artifacts}
        onReadFile={(p) => relayApi.readWorkspaceFile(backendOnline, activeTask.id, p, laneId)}
      />
    )
  }
  if (tab === 'files') {
    return applyTabFiles()
  }

  return (
    <PreviewPane
      mode="browser"
      previewPaths={
        view?.task.orchestration.project
          ? [...view.task.orchestration.project.files, ...view.task.orchestration.project.references]
          : undefined
      }
      taskFiles={
        view
          ? presentFiles({
              ...view.task.orchestration.project?.source,
              ...view.task.orchestration.documents,
            })
          : undefined
      }
      delivered={view?.task.orchestration.status === 'completed'}
      key={JSON.stringify([activeTask.id, laneId])}
      discuss={drawer?.discuss}
      showChat={() => {
        if (drawer) return drawer.go()
        if (view && window.matchMedia('(max-width: 760px)').matches) {
          setLeftTab('chat')
          return
        }
        setSplitOpen(true)
        if (setLaneId === setLeftLaneId) setRightTab('chat')
        else setLeftTab('chat')
      }}
      taskId={activeTask.id}
      backendOnline={backendOnline}
      lanes={lanes}
      selectedLaneId={laneId}
      onSelectLane={setLaneId}
      artifacts={activeTask.artifacts}
      onReadFile={(p) => relayApi.readWorkspaceFile(backendOnline, activeTask.id, p, laneId)}
    />
  )
}
