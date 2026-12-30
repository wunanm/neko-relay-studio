import type { Entry, Summary, Task } from '../../services/core'
import type { Jump } from '../../services/observe'

export type CoreView = {
  mergeActions?: React.ReactElement
  writeback?: import('./useWriteback').WritebackPreview
  refreshLedger?: () => void
  focusNode: (node: string) => void
  observation: 'live' | 'retry' | 'sync' | 'stale'
  position: {
    log?: number
    step?: string
    chat?: number
    terminal?: 'watch' | 'log' | 'shell' | 'history'
    historyCall?: string
    focus?: string
    splitShell?: boolean
    shellTabs?: number[]
    activeShell?: number
    request?: number
  }
  amend: (note: string, maxCalls: number) => Promise<void>
  task: Task
  ledger: Entry[]
  member: string
  selectMember: (name: string) => void
  progress: (jump: Jump) => React.ReactElement
}
export type DeskProps = {
  onPreview: () => void
  render: (view: CoreView) => React.ReactElement
  pending?: (progress: React.ReactElement) => React.ReactElement
  id: string
  online: boolean
  stream: { ready: boolean; epoch: number }
  updatedAt: string
  onSync: (
    id: string,
    status: string,
    updatedAt: string,
    update?: Pick<Summary, 'author' | 'reviewer' | 'teamIds' | 'planVersion'>
  ) => void
}
