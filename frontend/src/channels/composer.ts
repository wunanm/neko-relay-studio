import type { Channel } from './api'

export type Attachment = { name: string; image?: string; text?: string }

export async function readAttachment(file: File): Promise<Attachment> {
  const name = file.name
  if (
    !name ||
    name.length > 120 ||
    /^[.]|[\\/\x00-\x1f]|secret|credential|id_rsa|\.env|[.](pem|key|pfx|p12|kdbx)$/i.test(name)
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
  if (file.size > 48000) throw Error('文本最多 12000 字')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  if (!text || text.includes('\0') || text.length > 12000) throw Error('请提供 1 至 12000 字的 UTF-8 文本')
  return { name, text }
}

// Only a leading, unambiguous address can wake a member. Quoted @s and
// email addresses inside the message are ordinary text.
export function address(text: string, members: Channel['members'], name: (id: string) => string) {
  const recipients: Channel['members'] = []
  let rest = text.trimStart()
  while (rest.startsWith('@')) {
    const token = /^@([^\s@，,、:：]+)/u.exec(rest)?.[1]
    const matches = members.filter((member) => name(member.id) === token)
    if (matches.length !== 1) return { recipients, rest, invalid: true }
    if (!recipients.includes(matches[0])) recipients.push(matches[0])
    rest = rest.slice(1 + token!.length).replace(/^[\s，,、:：]+/u, '')
  }
  return { recipients, rest, invalid: false }
}

// Keep native ids for search, reply and cancellation. A failed or unanswered
// send must stay visible even if its sibling has a complete answer.
export function pairedQuestions(messages: import('./api').Message[]) {
  const byBatch = new Map<string, import('./api').Message>()
  const sibling = new Map<string, import('./api').Message>()
  const hidden = new Set<string>()
  for (const message of messages) {
    if (!message.batch || message.kind !== 'ask' || message.unconfirmed) continue
    const first = byBatch.get(message.batch)
    if (!first) {
      byBatch.set(message.batch, message)
      continue
    }
    if (
      !sibling.has(first.id) &&
      first.target !== message.target &&
      first.text === message.text &&
      first.quote === message.quote
    ) {
      sibling.set(first.id, message)
      hidden.add(message.id)
    }
  }
  return { sibling, hidden }
}
