import type { RequestOf } from './rpc.mts'

type HistoryRow = {
  kind: string
  text: string
  thread?: string | null
  quote?: string | null
  profile?: unknown
  collapsed?: unknown
  unconfirmed?: unknown
}

const previousMaterials = /\n〔(?:本轮附件|资料库) · /
export function executionExcerpt(text: string) {
  return text
    .split(previousMaterials, 1)[0]
    .slice(0, 1000)
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
}

// An answer can repeat a private excerpt from its question. Check both ends
// even when the question is older than the last six rows shown by the composer.
export function shareableHistory(row: HistoryRow, thread: string, byId: ReadonlyMap<string, HistoryRow>) {
  function visible(message: HistoryRow, topic: string) {
    if (message.collapsed || message.unconfirmed || (message.thread ?? '') !== topic) return false
    const profile = message.profile
    return !(
      profile &&
      typeof profile === 'object' &&
      ('libraryCount' in profile || 'exploration' in profile)
    )
  }
  function plainQuestion(message: HistoryRow) {
    return message.kind === 'ask' && !message.quote && !previousMaterials.test(message.text)
  }
  function shareableAnswer(message: HistoryRow, topic: string) {
    if (message.kind !== 'reply' || !message.quote) return false
    const request = byId.get(message.quote)
    return !!request && plainQuestion(request) && visible(request, topic)
  }
  if (!visible(row, thread) || !executionExcerpt(row.text).trim()) return false
  if (row.kind === 'ask') return !row.quote
  if (!shareableAnswer(row, thread)) return false
  // A topic can be rooted at a private note. Never infer consent to forward
  // that note (or an answer derived from it) from the history switch.
  if (!thread) return true
  const root = byId.get(thread)
  return !!root && visible(root, '') && (plainQuestion(root) || shareableAnswer(root, ''))
}

export function validAttachmentName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 120 &&
    !/[\uD800-\uDFFF]/u.test(name) &&
    !/^[.]|[\\/]|secret|credential|id_rsa|\.env|[.](pem|key|pfx|p12|kdbx)$/i.test(name) &&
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
  const candidates = new Set<string>()
  for (const value of commandPaths(command)) {
    const file = value.replaceAll('\\', '/').replace(/^\.\//, '')
    if (
      !/\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|html?|svg|mdx?|txt|jsonc?|toml|ya?ml|xml|py|rs|go|java|kt|swift|c|cpp|cc|h|hpp|cs|rb|php|sh|sql)$/i.test(
        file
      )
    )
      continue
    if (file.split('/').some((part) => !part || part.startsWith('.') || part.toLowerCase() === '__proto__'))
      return
    candidates.add(file)
    if (candidates.size > 1) return
  }
  return [...candidates][0]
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
  conversation: NonNullable<RequestOf<'create'>['conversation']>
}): RequestOf<'create'> {
  const { command, images, candidates, native, ...scope } = input
  const target = explicitTarget(command)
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
      native,
      files: target ? [target] : [],
      references: [],
      test: '',
      proposeFiles: !target,
      generateTests: false,
    },
    approvalPolicy: { plan: 'required', merge: 'required' },
    budgets: { ...executionLimits },
  }
}
