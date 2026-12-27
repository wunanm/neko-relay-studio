import { taskSummary } from '../services/core'
import { useState, useEffect } from 'react'
import type { CoreView } from '../components/CoreDesk'
import type { Summary } from '../services/core'
import type { ModelCatalog } from '../types/relay'
import { channels, type Channel, type DrawerTab, type Person, type Seat } from './api'
import { Conversation } from './Conversation'
import { ChannelTask, type ChannelTaskDraft } from './ChannelTask'
import { Members } from './Members'
import { WorkspaceTools } from './WorkspaceTools'
import type { Materials } from './useChat'
import './shell.css'
import './workspaceChannel.css'

type Props = {
  view: CoreView
  catalog: ModelCatalog
  online: boolean
  go: (tab: DrawerTab) => void
  removed: ReadonlySet<string>
  switchTask: (id: string) => void
  openList: () => void
  created: (task: Summary) => void
}
function ignore() {}
export default function WorkspaceChannel({
  view,
  catalog,
  online,
  go,
  removed,
  switchTask,
  openList,
  created,
}: Props) {
  const { id, updatedAt, title, orchestration } = view.task
  const [channel, update] = useState<Channel>()
  const [people, team] = useState<Person[]>([])
  const [error, warn] = useState('')
  const [loading, refresh] = useState(true)
  const [attempt, retry] = useState(0)
  const [editor, edit] = useState<{ initial?: string }>()
  const [draft, compose] = useState<ChannelTaskDraft>()
  const [materials, select] = useState<Materials>()
  useEffect(() => {
    if (!online) return
    let disposed = false,
      done = false
    refresh(true)
    warn('')
    // A task can only use its own room. No fallback to the last visible chat.
    function match(index: { channels: Channel[]; people: Person[] }) {
      if (disposed || done) return
      const owner = index.channels.find((item) => item.tasks.some((task) => task.id === id))
      if (!owner) return
      update((old) => (old && old.id === owner.id && old.revision >= owner.revision ? old : owner))
      team(index.people)
    }
    if (!attempt)
      void channels
        .local()
        .then(match)
        .catch(() => {})
    void channels
      .index()
      .then((index) => {
        match(index)
        if (!disposed && !index.channels.some((item) => item.tasks.some((task) => task.id === id)))
          warn('未找到这个任务的关联会话。')
      })
      .catch((reason: Error) => {
        if (!disposed) warn(reason.message)
      })
      .finally(() => {
        done = true
        if (!disposed) refresh(false)
      })
    return () => {
      disposed = true
    }
  }, [id, online, attempt])

  if (!channel?.tasks.some((item) => item.id === id))
    return (
      <div className="ns5 n-empty">
        {online ? error || '正在打开任务所属会话…' : '连接恢复后可查看会话。'}
        {error && (
          <button type="button" onClick={() => retry((n) => n + 1)}>
            重新加载
          </button>
        )}
      </div>
    )
  const room = {
    ...channel,
    tasks: channel.tasks
      .filter((task) => !removed.has(task.id))
      .map((task) =>
        task.id === id
          ? { ...task, updatedAt, title, status: orchestration.status, version: orchestration.planVersion }
          : task
      ),
  }
  async function save(title: string, members: Seat[], _direct?: boolean, groupHistory?: boolean) {
    const result = await channels.save({
      action: 'edit',
      id: room.id,
      revision: room.revision,
      kind: room.kind,
      title,
      members,
      groupHistory,
    })
    update(result.channel)
    edit(undefined)
  }
  return (
    <div className="ns5 n-workspace-channel">
      {error && (
        <div role="alert">
          {error}
          <button type="button" onClick={() => retry((n) => n + 1)}>
            刷新接入
          </button>
        </div>
      )}
      <Conversation
        key={room.id}
        channel={room}
        online={online}
        people={people}
        update={update}
        report={ignore}
        showList={openList}
        initialJob={id}
        executed={(task) => created(taskSummary(task))}
        pin={switchTask}
        manage={(initial) => edit({ initial })}
        openDrawer={(tab) => {
          if (tab) go(tab)
        }}
        projects={[]}
        materials={materials}
        task={(text, source, related, path, candidate, consume, image) =>
          compose({ id: room.id, text, source, related, path, candidate, consume, image })
        }
        tools={(chat) => <WorkspaceTools chat={chat} view={view} select={select} catalog={catalog} />}
      />
      {editor && (
        <Members
          {...editor}
          channel={room}
          people={people}
          loading={loading}
          save={save}
          close={() => edit(undefined)}
        />
      )}
      {draft && draft.id === room.id && (
        <ChannelTask
          channel={room}
          people={people}
          online={online}
          draft={draft}
          close={() => compose(undefined)}
          created={created}
        />
      )}
    </div>
  )
}
