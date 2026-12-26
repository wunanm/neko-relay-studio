import { discussInChat } from './TaskExecution'
import { ProjectBinding } from './ProjectFiles'
import { ChannelHeader } from './ChannelHeader'
import { MessageStream } from './MessageStream'
import { Composer } from './Composer.tsx'
import { RelayGrantSheet } from './RelayGrantSheet'
import { ReceiptSheet } from './ReceiptSheet'
import { TaskDrawer } from './TaskDrawer'
import { Sheet } from './Members'
import { useChat, type Props, type Chat } from './useChat'
export type { Consultations } from './useRoom'

export function Conversation(props: Props & { tools?: (chat: Chat) => React.ReactNode }) {
  const chat = useChat(props)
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
  return (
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
      <MessageStream chat={chat} />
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
      {drawer && progressPanel && (job || drawer === 'files') && (
        <TaskDrawer
          key={job?.id ?? channel.id}
          job={job}
          channel={channel}
          update={chat.update}
          tab={drawer}
          go={openDrawer}
          panel={progressPanel}
          discuss={(note, image) => discussInChat(chat, note, image)}
          attach={attach}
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
            转任务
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
}
