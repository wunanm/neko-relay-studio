import { SlidersHorizontal } from 'lucide-react'

import React from 'react'
import type { Workspace } from './useWorkspace'
export const CoreDesk = React.lazy(() =>
  import('../components/CoreDesk').then((m) => ({ default: m.CoreDesk }))
)
export function AdvancedTaskButton({ workspace }: { workspace: Workspace }) {
  const { worker, setModalOpen } = workspace
  return !worker ? (
    <button
      type="button"
      className="icon-tiny"
      aria-label="高级自定义编排"
      title="高级自定义编排 · 成员、模板与预算"
      onClick={() => setModalOpen(true)}
    >
      <SlidersHorizontal size={15} />
    </button>
  ) : null
}
