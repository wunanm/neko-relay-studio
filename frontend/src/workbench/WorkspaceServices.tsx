import React from 'react'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { ExtensionCenter } from '../components/ExtensionCenter'
import type { Workspace } from './useWorkspace'
const MemberCenter = React.lazy(() =>
  import('../components/MemberCenter').then((module) => ({ default: module.MemberCenter }))
)

export function WorkspaceServices({
  workspace,
  compact = false,
}: {
  workspace: Workspace
  compact?: boolean
}) {
  const { rows, backendOnline, checking, setStarter, setModalOpen, setPluginDraft, inbox, selected } =
    workspace
  return (
    <>
      <ErrorBoundary>
        <React.Suspense fallback={null}>
          <MemberCenter
            compact={compact}
            ready={backendOnline && !checking}
            empty={!rows.length}
            start={(id, page) => {
              setStarter({ id, page })
              setModalOpen(true)
            }}
          />
        </React.Suspense>
      </ErrorBoundary>
      <ExtensionCenter
        compact={compact}
        tasks={rows}
        activeId={compact && inbox ? undefined : selected?.id}
        draft={(text) => {
          setPluginDraft(text)
          setModalOpen(true)
        }}
      />
    </>
  )
}
