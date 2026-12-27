import { useLayoutEffect, useRef } from 'react'
import type { Workspace } from '../workbench/useWorkspace'
import type { Channel } from './api'
import type { WorkbenchPaneStore } from './workbenchPaneStore'

type Props = {
  workspace: Workspace
  pane: WorkbenchPaneStore
  rows: Channel[]
  loading: boolean
  refresh: () => Promise<void>
  select: (id: string) => void
  remember: (id: string) => void
  show: (list: boolean) => void
}
// Selecting a project must resolve its actual owner. A creator's new task may
// reach the task stream before the channel index has been updated.
export function useProjectNavigation({
  workspace,
  pane,
  rows,
  loading,
  refresh,
  select,
  remember,
  show,
}: Props) {
  const { inbox, linkedTask, linkConversation, activeText, backendOnline, leftTab } = workspace
  const previous = useRef(inbox)
  const applied = useRef<string>()
  const retried = useRef<string>()
  const wanted = linkedTask ?? (!inbox ? activeText?.id : undefined)
  const owner = wanted ? rows.find((row) => row.tasks.some((task) => task.id === wanted))?.id : undefined
  useLayoutEffect(() => {
    if (inbox !== previous.current) {
      previous.current = inbox
      if (inbox) {
        pane.openDrawer()
      }
    }
    if (!wanted) {
      applied.current = undefined
      retried.current = undefined
      return
    }
    if (!owner) {
      if (!loading && backendOnline && retried.current !== wanted) {
        retried.current = wanted
        void refresh()
      }
      return
    }
    if (applied.current !== wanted || linkedTask) {
      applied.current = wanted
      retried.current = undefined
      remember(owner)
      select(owner)
      pane.pin(wanted)
      pane.openDrawer(leftTab === 'chat' ? 'relay' : leftTab)
      show(false)
      if (linkedTask) linkConversation(undefined)
    }
  }, [
    wanted,
    owner,
    select,
    linkConversation,
    linkedTask,
    inbox,
    backendOnline,
    leftTab,
    pane,
    loading,
    refresh,
    remember,
    show,
  ])
  return { missing: !!wanted && !owner, applied }
}
