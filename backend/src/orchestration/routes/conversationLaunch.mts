import {
  commandPaths,
  effectiveHistory,
  excludedPath,
  executionExcerpt,
  executionIntent,
  executionLimits,
  executionPaths,
  executionScope,
  executionTier,
  historyLimits,
  relatedHistory,
  shareableHistory,
  validAttachmentName,
} from '../../../../packages/protocol/index.mts'
import { channelFileAllowed } from '../../workspaceFilePolicy.mts'
import { safeReconPath } from '../recon.mts'
import { fail } from '../taskDefinition.mts'
import type { CommandBody, RouteServices } from './services.mjs'

type Store = RouteServices['session']['store']

// Resolve IDs against *this* room, never trust a client-provided transcript. These
// are references, kept out of command, recon paths, write scope and approval grants.
export function conversationContext(actor: string, input: CommandBody, store: Store, recipients: string[]) {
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
  const scope = executionScope(input.command ?? '')
  const paths = executionPaths(input.command ?? '')
  const intent = executionIntent(input.command ?? '')
  if (intent.mode !== 'edit' || paths.conflict)
    fail(403, 'READ_ONLY_INTENT', '本轮仅讨论、等待确认或修改范围冲突，未发起工程调用。请核对需求。')
  // A restricted edit cannot inherit authority over native checkouts, project
  // tests, chat history or external inputs. Recompute this before any read.
  if (
    intent.readRestricted &&
    (!intent.readBoundary ||
      !scope.files.length ||
      scope.references.length ||
      planning.native !== false ||
      context ||
      execution.history.length ||
      execution.attachments.length ||
      execution.quotedMessageId ||
      execution.omitQuotedQuestion ||
      execution.runCompanion ||
      execution.companionTest ||
      execution.projectTypes ||
      execution.reviewCompanionImports ||
      execution.draftUnit)
  )
    fail(403, 'READ_ONLY_INTENT', '限读任务只能使用指定文件快照，不能附加历史、附件、原生工作区或其他检查。')
  const validPath = (file: string) =>
    executionTier(file) !== 3 &&
    (file.startsWith('.github/')
      ? channelFileAllowed(file.slice(8)) && safeReconPath(file.slice(8))
      : channelFileAllowed(file) && safeReconPath(file))
  if (
    paths.blocked ||
    ![
      ...paths.modify,
      ...paths.references,
      ...paths.forbiddenPaths.map((f) => (f.endsWith('/') ? `${f}example.ts` : f)),
    ].every(validPath)
  )
    fail(403, 'PROTECTED_FILE', '路径无效或涉及受保护的文件，不能读取或发送。')
  if (
    JSON.stringify(planning.files) !== JSON.stringify(scope.files) ||
    JSON.stringify(planning.references) !== JSON.stringify(scope.references) ||
    JSON.stringify(planning.forbiddenPaths) !== JSON.stringify(scope.forbiddenPaths) ||
    planning.autoScopeLimit !== scope.autoScopeLimit ||
    planning.proposeFiles !== scope.proposeFiles ||
    Object.keys(planning).some(
      (k) =>
        ![
          'tiered',
          'native',
          'engineering',
          'files',
          'references',
          'test',
          'proposeFiles',
          'generateTests',
          'autoScopeLimit',
          'forbiddenPaths',
        ].includes(k)
    ) ||
    planning.test ||
    input.automation ||
    planning.generateTests ||
    planning.mcp ||
    (input.budgets?.maxCost &&
      (input.budgets.maxCost.currency !== 'CNY' ||
        !(input.budgets.maxCost.amount > 0 && input.budgets.maxCost.amount <= 20))) ||
    !input.budgets?.maxCalls ||
    input.budgets.maxCalls > executionLimits.maxCalls ||
    !input.budgets.maxWallMs ||
    input.budgets.maxWallMs > executionLimits.maxWallMs
  )
    fail(403, 'INVALID_EXECUTION_SCOPE', '请核对本次执行范围与预算，或使用高级编排。')
  const room = store.channel(channelId)
  const { binding, attachments } = execution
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
  const { material, localQuestion } = resolveHistory(
    store,
    channelId,
    execution,
    room.kind === 'direct' || (room.preferences.history ?? !room.preferences.prior),
    room.members.map((member) => member.id),
    recipients
  )
  const denied = [...scope.references, ...scope.forbiddenPaths]
  const conversationHint = scope.files.length ? '' : searchHint(material, localQuestion, denied)
  return { material, conversationHint }
}
function resolveHistory(
  store: Store,
  channelId: string,
  execution: NonNullable<CommandBody['conversation']>,
  enabled: boolean,
  members: string[],
  recipients: string[]
) {
  const { binding, thread, history, attachments } = execution
  const historyEnabled = enabled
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
  const quoteId = execution.quotedMessageId
  if (quoteId) {
    const [quoted] = store.channelMessages(channelId, [quoteId])
    if (quoted?.kind !== 'reply' || history.includes(quoteId))
      fail(409, 'HISTORY_CHANGED', '引用回复已失效，请重新选择。')
    byId.set(quoteId, quoted)
  }
  let pending = [...byId.values()]
  for (let i = 0; pending.length && i < 32; i++) {
    const missing = [
      ...new Set(pending.flatMap((row) => (row.quote && !byId.has(row.quote) ? [row.quote] : []))),
    ]
    if (!missing.length) break
    pending = store.channelMessages(channelId, missing)
    for (const source of pending) byId.set(source.id, source)
  }
  const quote = quoteId ? byId.get(quoteId) : undefined
  const sameRecipient = recipients.length === 1 && recipients[0] === quote?.sender
  if (execution.omitQuotedQuestion && !quote) fail(403, 'INVALID_HISTORY', '请先选择引用的回复。')
  if (quote?.quote && history.includes(quote.quote) && (execution.omitQuotedQuestion || !sameRecipient))
    fail(403, 'INVALID_HISTORY', '原提问的共享设置或接收成员已变化，请重新确认。')
  const shareable = (row: (typeof records)[number]) =>
    shareableHistory(row, thread ?? '', byId, binding, members)
  if (quote && !shareable(quote)) fail(409, 'HISTORY_CHANGED', '引用跨话题或包含不可分享的资料。')
  if (records.length !== history.length || records.some((row, i) => row.id !== history[i] || !shareable(row)))
    fail(409, 'HISTORY_CHANGED', '消息已撤回或隐藏，请重新核对本轮上下文。')
  const included = effectiveHistory(relatedHistory(records, quote))
  const material = {
    ...(quote && {
      quotedReply: { sender: quote.sender, text: executionExcerpt(quote.text, historyLimits.reply) },
    }),
    history: included.map(({ row, excerpt }) => ({
      sender: row.sender,
      text: excerpt,
      ...(row.id === quote?.quote && { forQuotedReply: true }),
    })),
    attachments,
  }
  // A legacy client may explicitly quote just the answer. Do not expand
  // disclosure. Only an exact, ordinary path may help local lookup, and
  // only if the same worker is the sole recipient and sharing is enabled.
  const localQuestion =
    enabled &&
    quote?.quote &&
    sameRecipient &&
    !execution.omitQuotedQuestion &&
    !history.includes(quote.quote)
      ? byId.get(quote.quote)?.text
      : undefined
  return { material, localQuestion }
}

function searchHint(
  material: ReturnType<typeof resolveHistory>['material'],
  localQuestion: string | undefined,
  denied: string[]
) {
  const questions = material.history
    .filter((m) => m.sender === 'user')
    .slice(-3)
    .reverse()
  const texts = questions.map((m) => m.text)
  if (localQuestion) texts.unshift(executionExcerpt(localQuestion))
  for (const text of texts) {
    const paths = [...commandPaths(text)].map((file) => file.replace(/^\.\//, ''))
    if (!paths.length) continue
    const forbidden = [...denied, ...executionPaths(text).forbiddenPaths]
    return paths
      .filter(
        (file) =>
          executionTier(file) === 1 &&
          safeReconPath(file) &&
          channelFileAllowed(file) &&
          !excludedPath(file, forbidden)
      )
      .slice(0, 3)
      .join(' ')
  }
  // Answers are reference data. Never give a path named only by a model
  // the same ranking treatment as the user's original question.
  const reply = material.quotedReply?.text
  const hints = questions.map((m) => m.text)
  if (reply) hints.push(reply.replace(/\S*[./\\]\S*/g, ' '))
  return executionExcerpt(hints.join(' '), 4000)
}
