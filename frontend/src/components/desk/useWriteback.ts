import { useEffect, useMemo, useState } from 'react'
import { presentFiles, type Task } from '../../services/core'

type State = Task['orchestration']
type Choice = { id: string; nodeId: string }
type Preview = {
  review?: { subjectHash: string; digest: string; choices: Choice[] }
  revisions?: { file: string; before: string | null; after: string | null }[]
  pending?: NonNullable<State['mergePending']>['files']
  diskHash?: string
  batches?: State['reviewBatches']
}

export const mergeNotice = (view: Preview) =>
  view.pending?.length
    ? '同一位置有外部修改，请在审批区逐段选择保留的内容。'
    : view.review?.choices.length
      ? '已按你的选择合并，请确认最终 Diff。'
      : '检测到外部改动，已自动无冲突融合，请确认最终 Diff。'

// Keep the live disk comparison local to the desktop. Task evidence, reviewed
// attempts and the approved candidate must retain their original identities.
export function deliveryView(state: State, preview?: Preview) {
  const disk = state.project?.writebackSource
  const rows = preview?.revisions
  if (!state.project || (!disk && !rows)) return state
  const source = presentFiles({
    ...state.project.source,
    ...disk,
    ...Object.fromEntries((rows ?? []).map((r) => [r.file, r.before])),
  })
  const documents = { ...state.documents, ...Object.fromEntries((rows ?? []).map((r) => [r.file, r.after])) }
  return { ...state, project: { ...state.project, source }, documents }
}

export function useWriteback(task?: Task) {
  const s = task?.orchestration
  const needsReview = s?.status === 'awaiting_merge_approval' && !!s.project && !task?.writebackIssue
  const desktop = window.desktopAPI?.project
  const id = needsReview && desktop ? task?.id : undefined
  const expectedUpdatedAt = task?.updatedAt
  const subjectHash = s?.subjectHash
  const scope = JSON.stringify([id, expectedUpdatedAt, subjectHash, task?.replan?.changed])
  const [request, setRequest] = useState<{ scope: string; choices?: Choice[]; diskHash?: string }>()
  const [reply, setReply] = useState<{
    scope: string
    request: typeof request
    data?: Preview
    error?: string
  }>()
  const active = reply?.scope === scope && reply.request === request ? reply : undefined
  const view = active?.data
  useEffect(() => {
    if (!desktop || !id) return
    let live = true
    const selection = request?.scope === scope ? request : undefined
    desktop({
      action: 'writebackPreview',
      id,
      body: { expectedUpdatedAt, subjectHash, choices: selection?.choices, diskHash: selection?.diskHash },
    })
      .then((data) => {
        if (live) setReply({ scope, request, data: data as Preview })
      })
      .catch((e) => {
        if (live) setReply({ scope, request, error: e instanceof Error ? e.message : '无法核对写入文件。' })
      })
    return () => {
      live = false
    }
  }, [desktop, id, expectedUpdatedAt, subjectHash, scope, request])
  const display = useMemo(() => s && deliveryView(s, view), [s, view])
  return {
    view,
    display,
    loading: !!id && !active,
    error: active?.error,
    blocked: !!id && (!view || !!view.pending?.length),
    resolve: (choices: Choice[]) => setRequest({ scope, choices, diskHash: view?.diskHash }),
    refresh: () => {
      if (id) setRequest({ scope })
    },
  }
}

export type WritebackPreview = Preview
