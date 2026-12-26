import { estimateTokens } from '../services/context'
import type { Task } from '../services/core'
import type { Usage } from '../types/relay'
import type { Message, Option, Receipt } from './api'
import type { Attachment } from './composer'

// Mirror roomPrompt.promptFor. Do not include local archive rows, hidden messages,
// other topics or a second copy of the same human question in a parallel batch.
type Scope = {
  thread: string
  direct: boolean
  groupHistory: boolean
  fresh: boolean
  quote?: string
  budget?: number
}
export function historyBudget(contextWindow: number | undefined, message: string, files: Attachment[]) {
  const size =
    contextWindow && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? contextWindow : 32768
  const attached = files.reduce((sum, item) => sum + (item.text?.length ?? (item.image ? 2048 : 0)), 0)
  return Math.min(
    32000,
    Math.max(0, Math.floor((size - Math.min(8192, size / 4)) * 0.85) - message.length - attached)
  )
}
export function effectiveHistory(messages: Message[], scope: Scope) {
  const { thread, direct, groupHistory, fresh, quote } = scope
  const windowed = groupHistory && !thread && !direct
  const available = (row: Message) =>
    !row.collapsed && !row.unconfirmed && !['notice', 'withdrawn', 'delivery', 'note'].includes(row.kind)
  const lookup = (id?: string) => (id ? messages.find((row) => row.id === id && available(row)) : undefined)
  const ref = lookup(quote)
  const root = fresh ? undefined : lookup(thread)
  const rows: Message[] = []
  if (!fresh && (windowed || direct || thread)) {
    for (let index = messages.length - 1; index >= 0 && rows.length < 24; index--) {
      const row = messages[index]
      if ((row.thread ?? '') !== thread || !available(row)) continue
      if (windowed && !['ask', 'reply'].includes(row.kind)) continue
      rows.push(row)
    }
  }
  const history: { name: string; text: string }[] = []
  const seen = new Set<string>(),
    batches = new Set<string>()
  let left = scope.budget ?? 32000
  for (const row of [ref, root, ...rows]) {
    if (!left || history.length >= 24) break
    if (!row || seen.has(row.id)) continue
    if (row.kind === 'ask' && row.batch) {
      if (batches.has(row.batch)) continue
      batches.add(row.batch)
    }
    const text = row.text.slice(0, left).replace(/[\uD800-\uDBFF]$/, '')
    history.unshift({ name: row.sender, text })
    left -= text.length
    seen.add(row.id)
  }
  return history
}

export function workspacePayload(
  history: ReturnType<typeof effectiveHistory>,
  draft: string,
  task: Pick<Task, 'command' | 'collaborationRecords'> | undefined,
  files: Attachment[]
) {
  const project = task ? [task.command.slice(0, 6000), ...(task.collaborationRecords ?? []).slice(-8)] : []
  const historyTokens = history.length
    ? estimateTokens(JSON.stringify(history.map((row) => [row.name, row.text])))
    : 0
  const projectTokens = project.length ? estimateTokens(JSON.stringify(project)) : 0
  const fileTokens = files.reduce(
    (sum, file) => sum + (file.text ? estimateTokens(file.text) + estimateTokens(file.name) : 0),
    0
  )
  return {
    history,
    project,
    historyTokens,
    projectTokens,
    fileTokens,
    draftTokens: estimateTokens(draft.trim()),
  }
}

export type UsageRow = { agent: string; latest: Usage; total: number; calls: number }
export function receiptSummary(
  receipts: Receipt[],
  choice: Option | undefined,
  target: string | undefined,
  picture: boolean
) {
  const members = new Map<string, UsageRow>()
  let latest: Usage | undefined
  const preset = picture ? choice?.imagePreset : choice?.textPreset
  for (const row of [...receipts].sort((a, b) => b.at.localeCompare(a.at))) {
    if (row.phase !== 'usage_recorded' || row.input == null || row.output == null) continue
    const usage = { input: row.input, output: row.output, cached: row.cached }
    const prev = members.get(row.model)
    members.set(row.model, {
      agent: prev?.agent ?? row.agentId,
      latest: prev?.latest ?? usage,
      total: (prev?.total ?? 0) + row.input + row.output,
      calls: (prev?.calls ?? 0) + 1,
    })
    if (
      !latest &&
      choice &&
      row.memberId === target &&
      row.agentId === choice.agentId &&
      row.model === choice.modelId &&
      (row.effort ?? '') === (choice.effort ?? '') &&
      (!row.driver || row.driver === choice.driver) &&
      (preset ?? '') === (row.preset ?? '')
    )
      latest = usage
  }
  return { latest, members: [...members] }
}
