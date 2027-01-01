import { executionIntent } from './executionIntent.mts'
import { executionScope, explicitTargets, sensitiveName } from './executionPaths.mts'
import type { RequestOf } from './rpc.mts'

type HistoryRow = {
  kind: string
  text: string
  sender?: string
  target?: string | null
  thread?: string | null
  quote?: string | null
  profile?: unknown
  collapsed?: unknown
  unconfirmed?: unknown
}

const previousMaterials = /\n〔(?:本轮附件|资料库) · /
// History is incidental input, unlike the current command. Skip sensitive
// exchanges altogether, including answers derived from a sensitive question.
const privateHistory =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[\w-]{12,}|\bBearer\s+\S|(?:token|api[_-]?key|password|secret|credential|authorization|密码|密钥|令牌)["']?\s*[:=：]\s*\S/i
export const historyLimits = { rows: 10, excerpt: 2500, reply: 12000, total: 16000 } as const
export function executionExcerpt(text: string, limit: number = historyLimits.excerpt) {
  return text
    .split(previousMaterials, 1)[0]
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
}

// Walk every quote back to a visible root. Limit both the depth and the
// number of rows looked up by the server. An exploration belongs to one project.
export function shareableHistory(
  row: HistoryRow,
  thread: string,
  byId: ReadonlyMap<string, HistoryRow>,
  binding?: string,
  members?: readonly string[]
) {
  function approvedProfile(p: unknown) {
    if (!p || typeof p !== 'object') return true
    if ('libraryCount' in p) return false
    if (!('exploration' in p)) return true
    const e = p.exploration
    return !!(binding && e && typeof e === 'object' && 'binding' in e && e.binding === binding)
  }
  function approvedMember(current: HistoryRow) {
    if (!members) return true
    const member = current.kind === 'ask' ? current.target : current.sender
    if (!member || !members.includes(member) || (current.kind === 'ask' && current.sender !== 'user'))
      return false
    const p = current.profile
    return !(p && typeof p === 'object' && 'memberId' in p && p.memberId && p.memberId !== member)
  }
  function chain(start: HistoryRow | undefined, topic: string) {
    let current = start
    for (let i = 0; current && i < 32; i++) {
      if (
        current.collapsed ||
        current.unconfirmed ||
        (current.thread ?? '') !== topic ||
        !['ask', 'reply'].includes(current.kind) ||
        privateHistory.test(current.text) ||
        !executionExcerpt(current.text).trim()
      )
        return false
      if (!approvedProfile(current.profile) || !approvedMember(current)) return false
      if (previousMaterials.test(current.text) && (current !== row || current.kind !== 'ask')) return false
      if (!current.quote) return current.kind === 'ask'
      const source = byId.get(current.quote)
      if (
        current.kind === 'reply' &&
        (source?.kind !== 'ask' || (members && source.target !== current.sender))
      )
        return false
      current = source
    }
    return false
  }
  return chain(row, thread) && (!thread || chain(byId.get(thread), ''))
}

// Only walk already selected IDs. Validation may inspect earlier ancestors,
// but it must never add any of them to the outgoing transcript.
export function relatedHistory<T extends HistoryRow & { id: string }>(rows: T[], quote?: T) {
  const selected = new Map(rows.map((m) => [m.id, m]))
  const chain = new Set<string>()
  let linked = !!quote
  let m = quote ?? rows.at(-1)
  while (m && !chain.has(m.id)) {
    chain.add(m.id)
    if (!m.quote) break
    if (m.kind === 'ask') linked = true
    m = selected.get(m.quote)
  }
  return linked ? rows.filter((row) => chain.has(row.id)) : rows
}

// Explicit quotes can point outside the recent window. The preview and
// request must include exactly the same IDs.
export function executionSelection<T extends HistoryRow & { id: string }>(
  messages: readonly T[],
  byId: ReadonlyMap<string, T>,
  thread: string,
  binding: string | undefined,
  members: readonly string[],
  include: boolean,
  quoteId?: string
) {
  if (!include) return []
  const canShare = (m: T) => shareableHistory(m, thread, byId, binding, members)
  if (quoteId) {
    const reply = byId.get(quoteId)
    const ask = reply?.quote && byId.get(reply.quote)
    return reply?.kind === 'reply' && ask && canShare(reply) ? [ask] : []
  }
  const rows: T[] = []
  for (let i = messages.length - 1; i >= 0 && rows.length < historyLimits.rows; i--)
    if (canShare(messages[i])) rows.unshift(messages[i])
  return relatedHistory(rows)
}

type ExcerptRow = Pick<HistoryRow, 'text'> & { kind?: string }
export function historyExcerpts(rows: readonly ExcerptRow[]) {
  let left: number = historyLimits.total
  const excerpts: string[] = []
  // Reserve the existing recent window first. Longer answers must not
  // displace earlier questions or increase the amount of user text shared.
  for (let i = rows.length - 1; i >= 0; i--) {
    excerpts[i] = executionExcerpt(rows[i].text, Math.min(historyLimits.excerpt, left))
    left -= excerpts[i].length
  }
  for (let i = rows.length - 1; i >= 0 && left > 0; i--) {
    const { kind, text } = rows[i]
    const used = excerpts[i].length
    if (kind !== 'reply' || !used || used >= text.length) continue
    excerpts[i] = executionExcerpt(text, Math.min(historyLimits.reply, used + left))
    left -= excerpts[i].length - used
  }
  return excerpts
}

// Compute the same effective set for preview and transport. IDs remain in
// original order and are revalidated against live records by the host.
export function effectiveHistory<T extends ExcerptRow>(rows: readonly T[]) {
  const excerpts = historyExcerpts(rows)
  return rows.flatMap((row, i) =>
    excerpts[i]
      ? [
          {
            row,
            excerpt: excerpts[i],
            truncated: excerpts[i].length < row.text.split(previousMaterials, 1)[0].length,
          },
        ]
      : []
  )
}
export function validAttachmentName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 120 &&
    !/[\uD800-\uDFFF]/u.test(name) &&
    !sensitiveName(name) &&
    !/^[.]|[\\/]|id_rsa|\.env/i.test(name) &&
    !Array.from(name).some((character) => character.charCodeAt(0) < 32)
  )
}

export function* commandPaths(command: string) {
  // Keep the complete token. Do not turn an absolute path or ../x.ts into x.ts.
  // Tokenise once. Repeated @ signs or separators in a long message
  // must not trigger quadratic rescans, and a drive prefix must stay intact.
  const tokens = command.slice(0, 65536).split(/[\s，。；、（）()<>："'「」\x60,;!?！？]+/u)
  for (const token of tokens) {
    if (!token || token.length > 502) continue
    const raw = token.replace(/^(?:[\p{Script=Han}]+)?@/u, '').replace(/[.:]$/, '')
    if (!/^[\p{L}\p{N}._$@/\\-]+\.[\p{L}\p{N}_$-]+$/u.test(raw)) continue
    yield raw
  }
}

// The desktop shows this exact file before submission. Ambiguous references
// remain proposals, and a planner cannot grant itself access to existing files.
export function explicitTarget(command: string) {
  const files = explicitTargets(command)
  return files?.length === 1 ? files[0] : undefined
}

export const executionLimits = { maxCalls: 8, maxWallMs: 30 * 60 * 1000 }
export function executionRequest(input: {
  idempotencyKey: string
  channelId: string
  channelRevision: number
  workspacePath: string
  command: string
  candidates: string[]
  native: boolean
  images: string[]
  budget?: number
  conversation: NonNullable<RequestOf<'create'>['conversation']>
}): RequestOf<'create'> {
  const { command, images, candidates, native, budget, ...scope } = input
  const target = executionScope(command)
  const size = Math.min(4, candidates.length)
  return {
    ...scope,
    command,
    title: Array.from(command.split('\n')[0]).slice(0, 54).join(''),
    mode: 'smart',
    preference: 'balanced',
    selection: { candidates },
    team: { mode: 'auto', size, parallelism: Math.min(size, 2) },
    ...(images.length && { context: { images } }),
    planning: {
      tiered: true,
      engineering: true,
      native: native && !executionIntent(command).readRestricted,
      ...target,
      test: '',
      generateTests: false,
    },
    approvalPolicy: { plan: 'required', merge: 'required' },
    budgets: {
      ...executionLimits,
      ...(budget !== undefined && { maxCost: { currency: 'CNY', amount: budget } }),
    },
    ...(budget !== undefined && {
      unknownResources: { grantsAllowed: true, allowedKinds: ['unknown_quota'] },
    }),
  }
}
