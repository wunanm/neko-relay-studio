import type { DrawerTab, Panel } from '../channels/api'
import type { Workspace } from './useWorkspace'
import { CoreDesk } from './TaskViews'
import { renderPaneContent } from './pane'

type Props = {
  id: string
  tab: DrawerTab
  go: Parameters<Panel>[2]
  discuss: Parameters<Panel>[3]
  workspace: Workspace
}

export default function ChatTaskPane({ workspace, id, tab, go, discuss }: Props) {
  const { backendOnline, stream, textTasks, syncTextTask, setLeftLaneId } = workspace
  return (
    <CoreDesk
      id={id}
      online={backendOnline}
      stream={stream}
      updatedAt={textTasks.find((task) => task.id === id)?.updatedAt ?? ''}
      onSync={syncTextTask}
      onPreview={() => go('preview')}
      render={(view) =>
        renderPaneContent(workspace, tab, null, setLeftLaneId, view, { go, discuss }) ?? <span hidden />
      }
    />
  )
}
