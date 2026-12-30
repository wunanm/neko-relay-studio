import { summaryNames, summarySchema } from '../../../packages/protocol/readOnlyCards.mts'
export type Widget = { kind: string; title: string; items: string[] }
export type Part = { text: string; widget?: Widget; legacy?: boolean; pending?: boolean; invalid?: boolean }
const encoder = new TextEncoder()
const sensitive =
  /密码|私钥|验证码|密钥|password|secret|api[ _-]?key|token|passcode|https?:\/\/|javascript:|data:|[^\x20-\uffff]|[\u007f\u202a-\u202e\u2066-\u2069<>]/i
const forms = ['single', 'multi', 'form', 'review']
const kinds = [
  ...forms,
  ...summaryNames,
  'Stack',
  'Text',
  'Metric',
  'Table',
  'Compare',
  'Tabs',
  'Bars',
  'Line',
  'Progress',
  'Actions',
  'Task',
]
function widget(source: string, legacy: boolean): Widget | undefined {
  if (source.length > 16384 || encoder.encode(source).length > (legacy ? 4096 : 16384)) return
  try {
    let kind: string, title: string, items: string[]
    if (legacy) {
      const value = JSON.parse(source)
      if (Object.keys(value).length !== 3 || !forms.includes(value.type)) return
      ;({ type: kind, title, items } = value)
    } else {
      const match = /^\s*root\s*=\s*([A-Za-z]+)\s*\(([\s\S]*)\)\s*$/.exec(source)
      if (!match || !kinds.includes(match[1])) return
      kind = match[1]
      // Only two JSON arguments. No expressions, callbacks, URLs or nested components.
      const args = JSON.parse(`[${match[2]}]`)
      if (args.length !== 2) return
      ;[title, items] = args
    }
    const form = forms.includes(kind)
    if (
      typeof title !== 'string' ||
      !title.trim() ||
      title.length > 80 ||
      sensitive.test(title) ||
      !Array.isArray(items) ||
      items.length > (form ? 6 : 32) ||
      items.length < (['single', 'multi'].includes(kind) ? 2 : 1) ||
      !items.every(
        (s) => typeof s === 'string' && s.trim() && s.length <= (form ? 80 : 320) && !sensitive.test(s)
      )
    )
      return
    items = items.map((s: string) => s.trim())
    if (form && new Set(items).size !== items.length) return
    if (
      ['Bars', 'Line', 'Progress'].includes(kind) &&
      !items.every((s: string) => /^[^|]+\|\d{1,9}(\.\d{1,6})?$/.test(s))
    )
      return
    if (kind === 'Progress' && items.some((s: string) => Number(s.split('|')[1]) > 100)) return
    if (
      kind === 'Task' &&
      !items.every((s: string) =>
        /^(?:状态|计划|审批|(?:步骤|成员)\|[1-9]\d?|(?:文件|差异|修订)\|[^|]+)$/.test(s)
      )
    )
      return
    if (
      ['Metric', 'Compare', 'Table', 'Tabs'].includes(kind) &&
      items.some((s: string) => s.split('|').length > 8 || !s.includes('|'))
    )
      return
    if (
      summaryNames.some((name) => name === kind) &&
      !summarySchema.safeParse({ kind, title, items }).success
    )
      return
    return { kind, title: title.trim(), items }
  } catch {
    return
  }
}
export function splitChat(raw: string, stream = false): Part[] {
  const parts: Part[] = []
  const marker = /\x60+|~{3,}|<neko-(?:open)?ui>/g
  let last = 0,
    fence = '',
    count = 0
  for (;;) {
    const match = marker.exec(raw)
    if (!match) break
    const tag = match[0]
    if (tag[0] !== '<') {
      if (!fence) fence = tag
      else if (tag[0] === fence[0] && tag.length >= fence.length) fence = ''
      continue
    }
    if (fence || raw[match.index - 1] === '\\') continue
    if (last < match.index) parts.push({ text: raw.slice(last, match.index) })
    const applyCount = () => {
      parts.push({ invalid: true, text: '[已达到 16 块上限，后续卡片未展开]' })
      const end = Math.max(raw.lastIndexOf('</neko-ui>') + 10, raw.lastIndexOf('</neko-openui>') + 14)
      if (end > marker.lastIndex && end < raw.length) parts.push({ text: raw.slice(end) })
      return parts
    }
    if (++count > 16) {
      return applyCount()
    }
    const end = `</${tag.slice(1)}`,
      from = marker.lastIndex,
      at = raw.indexOf(end, from)
    const next = raw.slice(from, at < 0 ? undefined : at).search(/<neko-(?:open)?ui>/)
    if (next >= 0) {
      parts.push({ text: '[卡片未完成]', invalid: true })
      last = marker.lastIndex = from + next
      continue
    }
    const applyAt = () => {
      parts.push({ text: stream ? '正在整理卡片…' : '[卡片未完成]', pending: stream, invalid: !stream })
      return parts
    }
    if (at < 0) {
      return applyAt()
    }
    const legacy = tag === '<neko-ui>'
    const card = widget(raw.slice(from, at), legacy)
    parts.push(
      card
        ? { widget: card, legacy, text: `${card.title}\n${card.items.map((item) => `• ${item}`).join('\n')}` }
        : { invalid: true, text: '[无效卡片，已跳过不受支持的格式]' }
    )
    last = marker.lastIndex = at + end.length
  }
  let tail = raw.slice(last)
  const at = tail.lastIndexOf('<')
  if (
    stream &&
    !fence &&
    at !== -1 &&
    ['<neko-ui>', '<neko-openui>'].some((s) => s.startsWith(tail.slice(at)))
  )
    tail = tail.slice(0, at)
  if (tail) parts.push({ text: tail })
  return parts
}
export const semanticText = (text: string) =>
  splitChat(text)
    .map((p) => p.text)
    .join('')
