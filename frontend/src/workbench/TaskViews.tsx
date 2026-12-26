import { SlidersHorizontal } from 'lucide-react'

import React from 'react'
import type { Workspace } from './useWorkspace'
export const CoreDesk = React.lazy(() =>
  import('../components/CoreDesk').then((m) => ({ default: m.CoreDesk }))
)
export function AdvancedTaskButton({ workspace }: { workspace: Workspace }) {
  const { isDesktopApp, worker, setModalOpen } = workspace
  return isDesktopApp && !worker ? (
    <button
      type="button"
      className="icon-tiny"
      aria-label="高级新建任务"
      title="高级新建任务 · 直接打开任务编辑器"
      onClick={() => setModalOpen(true)}
    >
      <SlidersHorizontal size={15} />
    </button>
  ) : null
}
