import type { CommandBody, RouteServices } from './services.mjs'
import {
  explicitTarget,
  executionLimits,
  executionExcerpt,
  shareableHistory,
  validAttachmentName,
} from '../../../../packages/protocol/index.mts'
import { channelFileAllowed } from '../../workspaceFilePolicy.mts'
import { safeReconPath } from '../recon.mts'
import { fail } from '../taskDefinition.mts'

type Store = RouteServices['session']['store']

// Resolve IDs against *this* room, never trust a client-provided transcript. These
// are references, kept out of command, recon paths, write scope and approval grants.
export function conversationContext(actor: string, input: CommandBody, store: Store) {
  const execution = input.conversation
  if (!execution) return
  const { channelId, channelRevision, planning, selection, context } = input
  if (
    actor !== 'desktop' ||
    input.launch !== 'first-plan' ||
    !channelId ||
    input.mode !== 'smart' ||
    !planning?.tiered ||
    !planning.engineering ||
    !selection?.candidates?.length ||
    input.project ||
    input.collaboration ||
    input.customPlan ||
    input.memory ||
    planning.exploration ||
    planning.fileOps ||
    planning.directoryOps ||
    (context && Object.keys(context).some((key) => key !== 'images'))
  )
    fail(403, 'INVALID_EXECUTION', '请从桌面会话重新发起工程任务。')
  const path = explicitTarget(input.command ?? '')
  if (
    (path && (!channelFileAllowed(path) || !safeReconPath(path))) ||
    JSON.stringify(planning.files) !== JSON.stringify(path ? [path] : []) ||
    planning.references?.length ||
    planning.test ||
    input.automation ||
    planning.generateTests ||
    planning.mcp ||
    input.budgets?.maxCost ||
    !input.budgets?.maxCalls ||
    input.budgets.maxCalls > executionLimits.maxCalls ||
    !input.budgets.maxWallMs ||
    input.budgets.maxWallMs > executionLimits.maxWallMs
  )
    fail(403, 'INVALID_EXECUTION_SCOPE', '请核对本次执行范围与预算，或使用高级编排。')
  const room = store.channel(channelId)
  const { binding, thread, history, attachments } = execution
  if (
    room.revision !== channelRevision ||
    room.preferences?.project?.id !== binding ||
    !input.workspacePath ||
    store.boundRoot(channelId) !== input.workspacePath
  )
    fail(409, 'BINDING_CHANGED', '项目或会话成员已经变更，请刷新后重新确认。')
  if (attachments.some((file) => !validAttachmentName(file.name)))
    fail(400, 'INVALID_EXECUTION_FILES', '不支持该文件名或敏感附件。')
  if (
    attachments.length + (context?.images?.length ?? 0) > 6 ||
    attachments.some((file) => file.text.includes('\0') || !file.text.isWellFormed() || !file.text.trim()) ||
    attachments.reduce((length, file) => length + file.text.length, 0) > 64000
  )
    fail(400, 'INVALID_EXECUTION_FILES', '本轮最多 6 个附件，文本合计不超过 64000 字。')
  const historyEnabled = room.kind === 'direct' || (room.preferences.history ?? !room.preferences.prior)
  if (history.length && (!historyEnabled || new Set(history).size !== history.length))
    fail(403, 'INVALID_HISTORY', '请核对本次任务的会话上下文。')
  const records = history.length ? store.channelMessages(channelId, history) : []
  const byId = new Map(records.map((row) => [row.id, row]))
  if (thread) {
    const [root] = store.channelMessages(channelId, [thread])
    if (!root || root.thread || root.collapsed || !['ask', 'reply', 'note'].includes(root.kind))
      fail(409, 'THREAD_CHANGED', '话题已变化，请返回主会话后重试。')
    byId.set(root.id, root)
  }
  const missing = [...byId.values()].flatMap((row) =>
    row.kind === 'reply' && row.quote && !byId.has(row.quote) ? [row.quote] : []
  )
  if (missing.length) {
    for (const source of store.channelMessages(channelId, missing)) byId.set(source.id, source)
  }
  if (
    records.length !== history.length ||
    records.some((row, i) => row.id !== history[i] || !shareableHistory(row, thread ?? '', byId))
  )
    fail(409, 'HISTORY_CHANGED', '消息已撤回或隐藏，请重新核对本轮上下文。')
  return {
    history: records.map((row) => ({
      sender: row.sender,
      text: executionExcerpt(row.text),
    })),
    attachments,
  }
}
