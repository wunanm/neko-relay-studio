import { lazy, Suspense } from 'react'
import type { TaskCandidate, TaskRelated } from './taskReferences'
import type { Summary } from '../services/core'
import { memberName, detail, option, type Channel, type Person } from './api'
import { Sheet } from './Members'

const NewTask = lazy(() =>
  import('../components/NewCommandModal').then((item) => ({ default: item.NewCommandModal }))
)

export type ChannelTaskDraft = {
  id: string
  text: string
  source?: string
  related?: TaskRelated[]
  path?: string
  consume?: () => void
  candidate?: TaskCandidate
  image?: string[]
}
export function ChannelTask({
  channel,
  people,
  online,
  draft,
  created,
  close,
}: {
  channel: Channel
  people: Person[]
  online: boolean
  draft: ChannelTaskDraft
  created: (task: Summary) => void
  close: () => void
}) {
  const lookup = (id: string) => people.find((person) => person.id === id)
  return (
    <Suspense
      fallback={
        <Sheet title="加载任务" close={close}>
          正在加载…
        </Sheet>
      }
    >
      <NewTask
        open
        initialWorkspace={draft.path}
        initialImages={draft.image}
        channelId={channel.id}
        channelRevision={channel.revision}
        related={draft.related}
        candidate={draft.candidate}
        channelLabels={Object.fromEntries(
          channel.members.flatMap((member) => {
            const person = lookup(member.id),
              routeChoice = option(person, member)
            return routeChoice && person
              ? [[routeChoice.agentId, [person.name, routeChoice.driver, detail(routeChoice)].join(' · ')]]
              : []
          })
        )}
        channelRoster={channel.members
          .map((member) => {
            const person = lookup(member.id),
              routeChoice = option(person, member)
            return (
              (person?.name ?? memberName(member.id, people) ?? member.id) +
              ' · ' +
              detail(routeChoice) +
              (routeChoice?.ready ? '' : '（不可用）')
            )
          })
          .join(' / ')}
        channelAgents={[...channel.members]
          .sort((previous, next) => Number(next.id === draft.source) - Number(previous.id === draft.source))
          .flatMap((member) => {
            const routeChoice = option(lookup(member.id), member)
            return routeChoice?.ready ? [routeChoice.agentId] : []
          })}
        pluginDraft={draft.text}
        backendOnline={online}
        onTextCreated={(task) => {
          draft.consume?.()
          created(task)
        }}
        onClose={close}
      />
    </Suspense>
  )
}
