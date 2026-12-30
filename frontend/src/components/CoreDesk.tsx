import { FolderOpen, RefreshCw } from 'lucide-react'
import type { Jump } from '../services/observe'
import { TaskLinks } from './TaskSections'

import './Revision.css'
import './CoreDesk.css'
import { DeskActions } from './desk/DeskActions'
import { DeskPlanning } from './desk/DeskPlanning'
import { DeskReport } from './desk/DeskReport'
import { DeskResults } from './desk/DeskResults'
import { DeskSummary } from './desk/DeskSummary'
import type { DeskProps } from './desk/types'
import { useDesk } from './desk/useDesk'

export type { CoreView } from './desk/types'

export function CoreDesk(props: DeskProps) {
  const { render } = props
  const model = useDesk(props)
  const {
    id,
    online,
    current,
    setTask,
    ledger,
    refresh,
    state,
    observation,
    readError,
    pump,
    member,
    position,
    scrollTop,
    camera,
    setBoardKey,
    restore,
    selectMember,
    error,
    setError,
    post,
    unavailable,
  } = model
  const progress = (jump: Jump) => {
    const renderTaskError = () => !current && !error && online && <p>{readError || '正在读取任务…'}</p>
    const renderTaskHeading = () => (
      <div className="core-heading">
        <p className="core-folder">
          <FolderOpen size={14} />
          {current?.workspacePath && /[/\\]text-spaces[/\\]/.test(current.workspacePath)
            ? '独立文本空间'
            : current?.workspacePath}
        </p>
        {current && <TaskLinks task={current} />}
        <button
          type="button"
          title="刷新任务"
          onClick={() => {
            setError('')
            model.writeback.refresh()
            refresh()
          }}
        >
          <RefreshCw size={15} />
        </button>
      </div>
    )
    const renderConnectionNotices = () => (
      <>
        {unavailable && <p role="alert">请先连接本地后端。已保存的协作任务会在重新连接后显示。</p>}
        {error && <p role="alert">{error}</p>}
        {renderTaskError()}
      </>
    )
    return (
      <section
        data-task={id}
        className="core-desk"
        ref={restore}
        onScroll={(e) => {
          scrollTop.current = e.currentTarget.scrollTop
        }}
        aria-label="任务详情"
      >
        <div className="core-content">
          {renderTaskHeading()}
          {renderConnectionNotices()}
          {current && state && (
            <>
              <DeskSummary model={model} jump={jump} />
              <DeskPlanning model={model} />
              <DeskReport model={model} />
              <DeskResults model={model} />
              <DeskActions model={model} />
            </>
          )}
        </div>
      </section>
    )
  }
  return current
    ? render({
        refreshLedger: () => pump.current?.request(),
        observation,
        task: current,
        writeback: model.writeback.view,
        mergeActions:
          current.orchestration.planning?.conversationExecution &&
          current.orchestration.status === 'awaiting_merge_approval' &&
          model.writeback.view &&
          !model.writeback.view.review &&
          !model.writeback.blocked &&
          !model.writeback.error &&
          !model.conflict &&
          !model.needsBatches &&
          !model.needsExtras &&
          !model.needsConsent &&
          !current.writebackIssue ? (
            <DeskActions model={model} inline />
          ) : undefined,
        focusNode: (node) => {
          if (!current.orchestration.plan?.nodes.some((n) => n.id === node)) return
          camera.current = { version: current.orchestration.planVersion, selected: node }
          position.current.step = node
          setBoardKey((n) => n + 1)
        },
        ledger,
        member,
        selectMember,
        progress,
        position: position.current,
        async amend(note, maxCalls) {
          const next = await post(`/${id}/amend`, {
            note,
            maxCalls,
            expectedUpdatedAt: current.updatedAt,
          })
          scrollTop.current = 0
          setTask(next)
          refresh()
        },
      })
    : props.pending
      ? props.pending(progress(() => {}))
      : progress(() => {})
}
