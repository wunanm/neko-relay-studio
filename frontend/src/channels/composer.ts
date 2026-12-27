import type { Channel, Option } from './api'
import type { Draft } from './drafts'

export function groupHistoryAllowed(draft: Draft, direct: boolean, thread: string, hasMaterials: boolean) {
  return !hasMaterials && !direct && !thread && !draft.taskId && !draft.resolveRound && !draft.handoff
}

// Preserve the source across local attachment copies without adding it to JSON requests.
export const projectQuote = Symbol('projectQuote')
export type Attachment = { name: string; image?: string; text?: string; [projectQuote]?: true }

export async function readAttachment(file: File): Promise<Attachment> {
  const name = file.name
  if (
    !name ||
    name.length > 120 ||
    /^[.]|[\\/]|secret|credential|id_rsa|\.env|[.](pem|key|pfx|p12|kdbx)$/i.test(name) ||
    Array.from(name).some((character) => character.charCodeAt(0) < 32)
  )
    throw Error('不支持隐藏文件或敏感附件')
  if (/^image\/(png|jpeg|webp)$/.test(file.type)) {
    if (file.size > 2 * 1024 * 1024) throw Error('图片最大 2 MiB')
    const image = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(Error('读取图片失败'))
      reader.readAsDataURL(file)
    })
    return { name, image }
  }
  if (file.size > 128000) throw Error('文本最多 32000 字')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  if (!text || text.includes('\0') || text.length > 32000) throw Error('请提供 1 至 32000 字的 UTF-8 文本')
  return { name, text }
}

// The picker and recipient parser share the same lexical boundaries. In particular
// an unfinished Markdown fence must not activate a paid recipient while editing.
function* mentionPositions(text: string) {
  const token =
    /^[ \t]*>.*$|(\x60{3,}|~{3,})[\s\S]*?(?:\1|(?![\s\S]))|\x60{2}[^\n]*?(?:\x60{2}|$)|\x60[^\x60\n]*(?:\x60|$)|“[^”\n]*(?:”|$)|「[^」\n]*(?:」|$)|"[^"\n]*(?:"|$)|@/gmu
  for (const match of text.matchAll(token)) {
    if (match[0] !== '@') continue
    const index = match.index
    if (!index || /[\s\p{Script=Han}，,、:：。！？!?；;（(【\x5b]/u.test(text[index - 1])) yield index
  }
}

export function mentionTrigger(text: string, caret: number) {
  if (text[caret - 1] !== '@') return false
  for (const index of mentionPositions(text)) if (index === caret - 1) return true
  return false
}

export function insertMention(text: string, caret: number, label: string) {
  const before = text.slice(0, caret)
  const after = text.slice(caret)
  const prefix = before.endsWith('@') ? before : before + (before && !/\s$/u.test(before) ? ' @' : '@')
  const value = prefix + label + (/^\s/u.test(after) ? '' : ' ')
  if (!mentionTrigger(value + after, prefix.length)) return
  return { text: value + after, caret: value.length }
}

export function address(text: string, members: Channel['members'], name: (id: string) => string) {
  const recipients: Channel['members'] = []
  const labels = members
    .map((member) => ({ member, label: name(member.id) }))
    .sort((a, b) => b.label.length - a.label.length)
  let invalid = false
  let unknown = false
  let rest = ''
  let next = 0
  for (const index of mentionPositions(text)) {
    if (index < next) continue
    const matches = labels.filter(({ label }) => {
      if (!label || !text.startsWith(label, index + 1)) return false
      const suffix = text.slice(index + 1 + label.length)
      return !suffix || /^[\s，,、:：。！？!?；;）)】\]]/u.test(suffix) || /^\.(?:\s|$)/u.test(suffix)
    })
    const match = matches[0]
    if (!match) {
      unknown = true
      continue
    }
    if (matches[1]?.label === match.label) {
      invalid = true
      continue
    }
    if (!recipients.includes(match.member)) recipients.push(match.member)
    rest += text.slice(next, index)
    next = index + 1 + match.label.length
  }
  rest = (rest + text.slice(next)).trim()
  return {
    recipients,
    invalid,
    unknown,
    rest: text.trimStart().startsWith('@') ? rest.replace(/^[\s，,、:：]+/u, '') : rest,
  }
}

// Keep native ids for search, reply and cancellation. A failed or unanswered
// send must stay visible even if its sibling has a complete answer.
export function pairedQuestions(messages: import('./api').Message[]) {
  const byBatch = new Map<string, import('./api').Message>()
  const sibling = new Map<string, import('./api').Message[]>()
  const hidden = new Set<string>()
  for (const message of messages) {
    if (!message.batch || message.kind !== 'ask' || message.unconfirmed) continue
    const first = byBatch.get(message.batch)
    if (!first) {
      byBatch.set(message.batch, message)
      continue
    }
    if (
      !sibling.get(first.id)?.some((other) => other.target === message.target) &&
      first.target !== message.target &&
      first.text === message.text &&
      first.quote === message.quote
    ) {
      sibling.set(first.id, [...(sibling.get(first.id) ?? []), message])
      hidden.add(message.id)
    }
  }
  return { sibling, hidden }
}

export { defaultRecipient } from '../shared/defaultRecipient'
export function compatibleDraft(previous: Option | undefined, current: Option | undefined) {
  if (!previous || !current) return false
  return (
    previous.key === current.key ||
    (previous.effort !== current.effort &&
      previous.driver === current.driver &&
      previous.agentId === current.agentId &&
      previous.modelId === current.modelId &&
      previous.model === current.model &&
      previous.price === current.price)
  )
}
