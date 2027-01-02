import { structuredPatch } from 'diff'
import type { Rights, Snapshot, Task } from './types'

const labels: Record<string, string> = {
  planning: '规划中',
  queued: '排队中',
  awaiting_approval: '待确认计划',
  awaiting_merge_approval: '待确认交付',
  awaiting_selection: '待选稿',
  awaiting_test: '待测试',
  pending: '等待中',
  reserved: '已分配',
  running: '执行中',
  testing: '测试中',
  verifying: '验收中',
  completed: '已完成',
  succeeded: '已完成',
  received: '已收到回复，内容待核对',
  passed: '通过',
  failed: '失败',
  blocked: '已阻塞',
  paused: '已暂停',
  rejected: '已结束，未采纳',
  needs_revision: '待修改',
  reconnecting: '等待恢复',
  cancelling: '取消中',
  cancelled: '已取消',
  skipped: '跳过',
}
export const label = (s: string) => labels[s] || s
export const member = (task: Task, id?: string | null) =>
  id ? (task.labels && Object.hasOwn(task.labels, id) ? task.labels[id] : id) : '等待分配'

// Limit edit distance on a phone. Never collapse an aborted diff to "no changes".
export function fileDiff(before: string, content: string) {
  if (before === content) return []
  const patch = structuredPatch('before', 'after', before, content, undefined, undefined, {
    context: 3,
    maxEditLength: 1200,
    timeout: 75,
  })
  return patch?.hunks.length ? patch.hunks : undefined
}

export const pending = (item: { status: string }) =>
  ['awaiting_approval', 'awaiting_merge_approval'].includes(item.status)
export const time = (value: string | number) =>
  value ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : ''
export type PhoneTab = 'chat' | 'progress' | 'approval' | 'request' | 'diff'
export function selectedPage(next: Snapshot, previous?: PhoneTab): PhoneTab {
  if (previous && (previous === 'chat' ? next.channels?.length : next.task)) return previous
  return next.channels?.length ? 'chat' : 'progress'
}
export type OrderMode = 'amend' | 'request'
export type OrderDraft = { mode?: OrderMode; text: string }

// A new text task belongs to this draft. Only an amendment depends on the
// selected task's current version. Keep retries within the original scope.
export function prepareOrder({ view, order }: { view?: Snapshot; order: OrderDraft }) {
  const task = view?.task
  const command = order.text.trim()
  if (!view || !task || !command || command.length > 2000) return
  const { modes } = orderOptions(task, view.rights)
  const selected = modes.find((item) => item.value === order.mode) ?? modes[0]
  if (!selected) return
  const mode = selected.value
  const { id, updatedAt, version, gate } = task
  const scope = mode === 'amend' ? [updatedAt, version, gate?.digest] : view.rights.member
  return {
    mode,
    hint: selected.hint,
    signature: JSON.stringify([id, mode, command, scope]),
    body: {
      command,
      note: command,
      id,
      updatedAt,
      ...(mode === 'amend' && { version, digest: gate?.digest, scope: 'all' }),
    },
  }
}

export function orderOptions(task: Task, rights: Rights) {
  const modes: { value: OrderMode; title: string; hint: string }[] = []
  if (rights.amend && task.amend)
    modes.push({
      value: 'amend',
      title: '补充当前任务要求',
      hint: '保留原预算，重新生成待确认计划。上版保留在历史中。',
    })
  if (rights.member)
    modes.push({
      value: 'request',
      title: '新建文字任务',
      hint: `发送给 ${member(task, rights.member)}，在同项目创建单人文字任务。确认计划后调用 1 次。`,
    })
  const permission =
    rights.amend && !task.amend
      ? '当前阶段或剩余预算不支持补充要求。'
      : !modes.length
        ? '此设备未获下达需求权限，可在桌面重新配对后授权。'
        : ''
  return { modes, permission }
}
