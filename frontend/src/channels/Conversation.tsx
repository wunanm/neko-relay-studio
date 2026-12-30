import { lazy, Suspense, useLayoutEffect, useState } from 'react'
import type { Workspace } from '../workbench/useWorkspace'
import { ChannelHeader } from './ChannelHeader'
import { Composer } from './Composer.tsx'
import { Sheet } from './Members'
import { MessageStream } from './MessageStream'
import { ProjectBinding } from './ProjectFiles'
import { ReceiptSheet } from './ReceiptSheet'
import { RelayGrantSheet } from './RelayGrantSheet'
import { discussInChat } from './TaskExecution'
import type { Materials } from './useChat'
import { type Chat, type Props, useChat } from './useChat'
import { useStreamModel } from './useStreamModel'
import { PaneSwitch, WorkbenchPane } from './WorkbenchPane'

export type { Consultations } from './useRoom'

const ChatTaskPane = lazy(() => import('../workbench/ChatTaskPane'))
export function Conversation(
  props: Props & { project?: Workspace; tools?: (chat: Chat) => React.ReactNode }
) {
  const [selection, select] = useState<Materials>()
  const [portal, mount] = useState<HTMLDivElement | null>(null)
  const projectId = props.project?.activeText?.id
  useLayoutEffect(() => {
    if (selection && selection.id !== projectId) select(undefined)
  }, [projectId, selection])
  const chat = useChat(
    props.project ? { ...props, materials: selection?.id === projectId ? selection : undefined } : props
  )
  const {
    loadFile,
    pick,
    choosing,
    target,
    thread,
    draft,
    channel,
    eligible,
    previous,
    person,
    name,
    at,
    auto,
    canRelay,
    advice,
    configure,
    apply,
    saved,
    drawer,
    job,
    openDrawer,
    progressPanel,
    boundary,
    explain,
    projects,
    fromComposer,
    bills,
    room,
    running,
    bill,
    attach,
  } = chat
  const stream = useStreamModel(chat)
  const inspected = props.previewJob ? channel.tasks.find((item) => item.id === props.previewJob) : job
  const consult = !!props.project && !!job && job.id === projectId && !!props.pane
  const shared = consult && !!drawer && drawer !== 'files' && job?.id === inspected?.id
  const showDesk = !!drawer && !!progressPanel && !!(inspected || (!props.previewJob && drawer === 'files'))
  const conversation = (
    <section
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault()
        void loadFile(event.dataTransfer.files)
      }}
      className="n-chat"
      aria-label="会话"
      onKeyDown={(event) => {
        if (event.key === 'Escape') pick(false)
      }}
    >
      <ChannelHeader chat={chat} />
      {props.tools?.(chat)}
      {consult && props.project && job && props.pane && (
        <Suspense fallback={<small role="status">正在加载项目工具…</small>}>
          <ChatTaskPane
            key={job.id}
            id={job.id}
            workspace={props.project}
            tab={shared && drawer ? drawer : 'relay'}
            target={shared ? props.pane.read().target : undefined}
            go={openDrawer}
            discuss={(text, image) => discussInChat(chat, text, image)}
            consult={{ chat, select, portal: shared ? portal : null }}
          />
        </Suspense>
      )}
      <MessageStream chat={stream} />
      <Composer chat={chat} />
      {choosing && (
        <RelayGrantSheet
          target={target}
          revision={channel.revision}
          eligible={eligible}
          previous={previous}
          person={person}
          name={name}
          at={at}
          auto={auto}
          canRelay={canRelay}
          advice={advice}
          configure={configure}
          apply={apply}
          remembered={!!saved}
          showChoices={!target && !thread && !draft.quote && !draft.taskId}
        />
      )}
      {boundary && (
        <Sheet title="本会话尚未关联任务" close={() => explain(false)}>
          <p>可以新建任务，或选择已有项目的目录起草工程任务。不会把旧对话和交付记录带入本群。</p>
          <ProjectBinding
            channel={channel}
            update={chat.update}
            open={() => {
              explain(false)
              openDrawer('files')
            }}
          />
          {!!projects.length && (
            <details className="n-projects">
              <summary>选择已有项目目录</summary>
              {projects.map((project) => (
                <button
                  type="button"
                  className="n-entry"
                  key={project.workspacePath}
                  title="使用这个目录打开高级自定义编排"
                  onClick={() => {
                    explain(false)
                    fromComposer(project.workspacePath)
                  }}
                >
                  <b className="n-cut">{project.title}</b>
                  <small>{project.workspacePath}</small>
                </button>
              ))}
            </details>
          )}
          <button
            type="button"
            className="n-primary"
            onClick={() => {
              explain(false)
              fromComposer()
            }}
          >
            转任务 · 高级编排
          </button>
        </Sheet>
      )}
      {bills && (
        <ReceiptSheet
          root={typeof bills === 'string' ? bills : undefined}
          room={room}
          jobs={running}
          name={name}
          close={() => bill(false)}
        />
      )}
    </section>
  )
  if (!props.pane) return conversation
  return (
    <div className="n-conversation-zone">
      {showDesk && <PaneSwitch pane={props.pane} />}
      {conversation}
      {drawer && progressPanel && showDesk && (
        <WorkbenchPane
          key={inspected?.id ?? channel.id}
          pane={props.pane}
          job={inspected}
          mount={shared ? mount : undefined}
          consult={
            consult && job?.id === inspected?.id
              ? () => {
                  openDrawer()
                  queueMicrotask(() => chat.input.current?.focus())
                }
              : undefined
          }
          channel={channel}
          update={chat.update}
          tab={drawer}
          go={props.pane.navigate}
          panel={progressPanel}
          discuss={(note, image) => discussInChat(chat, note, image)}
          attach={attach}
        />
      )}
    </div>
  )
}
