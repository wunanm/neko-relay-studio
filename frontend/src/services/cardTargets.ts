import type { Task } from './core'

export type CardTarget = {
  kind: 'status' | 'plan' | 'approval' | 'node' | 'member' | 'file' | 'diff' | 'revise'
  label: string
  value?: string
}
export type CardNavigation = {
  expired: boolean
  resolve: (item: string) => CardTarget | undefined
  open: (item: string) => Promise<void>
}

// A reply refers to the exact task seen when the message was sent. The model
// never provides identifiers for the task, the plan, or its attempts.
export function taskStamp(task: Task) {
  const s = task.orchestration
  return JSON.stringify([
    task.id,
    s.planVersion,
    s.planHash,
    s.subjectHash,
    s.status,
    s.attempts
      .filter((a) => a.planVersion === s.planVersion)
      .map((a) => [a.id, a.nodeId, a.status, a.agentId]),
  ])
}
export function targetFor(task: Task, stamp: string | undefined, item: string): CardTarget | undefined {
  if (!stamp || taskStamp(task) !== stamp) return
  const [kind, value, extra] = item.split('|')
  if (extra !== undefined) return
  const s = task.orchestration
  if (kind === '状态' && value === undefined) return { kind: 'status', label: '查看任务进度' }
  if (kind === '计划' && value === undefined && s.plan)
    return { kind: 'plan', label: `查看计划 · v${s.planVersion}` }
  if (
    kind === '审批' &&
    value === undefined &&
    ['awaiting_approval', 'awaiting_merge_approval'].includes(s.status)
  )
    return { kind: 'approval', label: '前往审批区' }
  if (!value || value.trim() !== value) return
  if ((kind === '步骤' || kind === '成员') && /^[1-9]\d?$/.test(value)) {
    const node = s.plan?.nodes[Number(value) - 1]
    if (!node) return
    if (kind === '步骤') return { kind: 'node', label: `定位步骤 ${value}`, value: node.id }
    const member = s.handoffs?.[node.id]?.to ?? s.assignments?.[node.id] ?? node.selection?.pinned
    if (member) return { kind: 'member', value: member, label: `筛选步骤 ${value} 的成员` }
  }
  if (
    (kind === '文件' || kind === '差异') &&
    s.project?.files.includes(value) &&
    !/(^\/|\\|:|(?:^|\/)\.\.?(?:\/|$))/.test(value)
  ) {
    if (kind === '差异' && (!Object.hasOwn(s.documents ?? {}, value) || s.documents?.[value] == null)) return
    return { kind: kind === '文件' ? 'file' : 'diff', label: `${kind} · ${value}`, value }
  }
  if (
    kind === '修订' &&
    s.plan &&
    [
      'awaiting_approval',
      'awaiting_test',
      'needs_revision',
      'awaiting_merge_approval',
      'awaiting_selection',
    ].includes(s.status)
  )
    return { kind: 'revise', value, label: `预填修订 · ${value}` }
}
