import { TaskSidebar } from './TaskSidebar'
import { TaskPanel } from './TaskPanel'
import type { Workspace } from './useWorkspace'

// A headless worker does not have access to the desktop's private channel index.
export default function WorkerShell({ workspace }: { workspace: Workspace }) {
  const { collapsed, selected } = workspace
  return (
    <div className={`orca-ide${collapsed && selected ? ' compact-nav' : ''}`}>
      <TaskSidebar workspace={workspace} />
      <TaskPanel workspace={workspace} />
    </div>
  )
}
