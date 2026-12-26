import { TaskSidebar } from './TaskSidebar'
import { TaskPanel } from './TaskPanel'
import type { Workspace } from './useWorkspace'

export default function ProjectView({ workspace }: { workspace: Workspace }) {
  const { collapsed, selected } = workspace
  return (
    <div className={`orca-ide${collapsed && selected ? ' compact-nav' : ''}`}>
      <TaskSidebar workspace={workspace} />
      <TaskPanel workspace={workspace} />
    </div>
  )
}
