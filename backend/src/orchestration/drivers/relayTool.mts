// A single inert result tool. The host alone advances the bounded state machine.
const actions = ['done', 'next', 'ask', 'stalled', 'limit', 'verified', 'revise']
export const relayTool = {
  type: 'function',
  function: {
    name: 'submit_relay',
    description: '提交本步正文和唯一决定。每轮只能调用一次，不执行外部操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'text', 'to', 'question', 'options'],
      properties: {
        action: { type: 'string', enum: actions },
        text: { type: 'string' },
        to: { type: 'string' },
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
      },
    },
  },
}
export const relayInstructions =
  '只提交一次 submit_relay。没有原生工具时仅返回完整参数 JSON 对象，不加代码围栏。字段 action、text（正文）、to（仅 next 填接手人 ID）、question（仅 ask 或 next 填问题）、options（仅 ask 可填最多四项）必须齐全。无关字符串填空串，无选项填空数组。需要用户决定用 ask，受阻用 stalled，额度耗尽用 limit。'
const fields = new Set(relayTool.function.parameters.required)
function textCommentary(value: string) {
  return typeof value === 'string' && value.length <= 320 && !/[{}[\]`]|NEKO_|submit_relay/i.test(value)
}
// JSON.parse validates syntax and decodes escaped keys. Each top-level colon
// outside a string represents one member, including ones JSON.parse overwrites.
export function scanObject(source: string, start: number) {
  let depth = 0
  let members = 0
  for (let index = start; index < source.length; index++) {
    const char = source[index]
    if (char === '"') {
      while (++index < source.length && source[index] !== '"') {
        if (source[index] === '\\') index++
      }
    } else if (char === '{' || char === '[') depth++
    else if (char === '}' || char === ']') {
      depth--
      if (!depth) return { end: index + 1, members }
    } else if (char === ':' && depth === 1) members++
  }
}
function nativeCommentary(value: string) {
  if (typeof value !== 'string' || value.length > 320) return false
  if (/^\s*NEKO_(?:DONE|NEXT|ASK|STALLED|LIMIT|VERIFIED|REVISE)(?:\s|$)/im.test(value)) return false
  // Check every candidate, even inside fences or wrappers. The tool arguments
  // are the only authority. Commentary is never returned or executed.
  for (let start = value.indexOf('{'); start >= 0; start = value.indexOf('{', start + 1)) {
    const candidate = scanObject(value, start)
    if (!candidate) continue
    try {
      if (Object.hasOwn(JSON.parse(value.slice(start, candidate.end)), 'action')) return false
    } catch {
      // Ordinary prose can mention braces without expressing a JSON decision.
    }
  }
  return true
}
// Accept one unambiguous object only. Never select the first valid result out of several.
function unwrap(raw: string | undefined) {
  if (typeof raw !== 'string' || raw.length > 200000) return
  const text = raw.trim()
  const start = text.indexOf('{'),
    end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return
  let before = text.slice(0, start),
    after = text.slice(end + 1)
  if (before.includes('```') || after.includes('```')) {
    if (!/```(?:json)?\s*$/i.test(before) || !/^\s*```/.test(after)) return
    before = before.replace(/```(?:json)?\s*$/i, '')
    after = after.replace(/^\s*```/, '')
  } else if ((before && !/[\s:：]$/.test(before)) || (after && !/^[\s。]/.test(after))) return
  if (!textCommentary(before) || !textCommentary(after)) return
  return text.slice(start, end + 1)
}
function parameters(result: { toolCalls?: unknown; summary?: unknown }) {
  if (result?.summary != null && typeof result.summary !== 'string') return
  const calls = result?.toolCalls
  if (calls === undefined) return unwrap(result?.summary ?? undefined)
  if (
    !Array.isArray(calls) ||
    calls.length !== 1 ||
    calls[0]?.type !== 'function' ||
    calls[0].function?.name !== relayTool.function.name ||
    !nativeCommentary(result.summary ?? '')
  )
    return
  return calls[0].function.arguments
}
export function readDecision(result: { toolCalls?: unknown; summary?: unknown }) {
  try {
    const data = parameters(result)
    if (typeof data !== 'string' || data.length > 200000) return
    const value = JSON.parse(data)
    if (!value || Array.isArray(value) || typeof value !== 'object') return
    const keys = Object.keys(value)
    if (keys.length !== scanObject(data, data.indexOf('{'))?.members || keys.some((key) => !fields.has(key)))
      return
    // Only text fallbacks may omit irrelevant empty fields.
    if (result.toolCalls !== undefined && keys.length !== fields.size) return
    const { action, text = '', to = '', question = '', options = [] } = value
    if (
      !actions.includes(action) ||
      typeof text !== 'string' ||
      typeof to !== 'string' ||
      typeof question !== 'string'
    )
      return
    if (text.length > 32000 || to.length > 180 || question.length > 400 || !validOptions(options)) return
    if (action !== 'ask' && options.length) return
    if (
      (action === 'next') !== Boolean(to) ||
      (action === 'next' || action === 'ask') !== Boolean(question.trim())
    )
      return
    if (action !== 'ask' && !text.trim()) return
    return { action, text: text.trim(), to, question: question.trim(), options }
  } catch {
    return
  }
}
function validOptions(options: string[]) {
  return (
    Array.isArray(options) &&
    options.length <= 4 &&
    new Set(options).size === options.length &&
    options.every((item) => typeof item === 'string' && item.trim() && item.length <= 100)
  )
}
