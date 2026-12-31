// Keep the original command for the worker. Only unquoted instructions and
// individual filename operands may participate in permission decisions.
const pairs = new Map([
  ['「', '」'],
  ['『', '』'],
  ['“', '”'],
  ['‘', '’'],
  ['"', '"'],
  ["'", "'"],
  ['\x60', '\x60'],
])
const copyPrefix =
  /(?:(?:文案|提示(?:语|文字|信息)?|文字|文本|字符串|标签|消息|标题|内容|按钮|报错|错误信息|message|label|text|caption|string)\s*(?:分别)?\s*(?:改成|改为|修改为|替换成|替换为|设为|设置为|换成|写成|为|是|to)|显示(?:错误信息|报错信息|文字|为)?|写着)\s*[:：=]?\s*$/iu
function isCopy(before: string, after: string, previousCopy: boolean) {
  return (
    copyPrefix.test(before) ||
    (/(?:[中里内]的?|文字|文案|字符串|文本)\s*$/u.test(before) &&
      /^\s*(?:改|换|修改|替换|更新)(?:成|为)\s*[「『“‘"'\x60]/u.test(after)) ||
    (previousCopy && /^\s*(?:、|和|与|及|或|,|，|and|(?:改|换|修改|替换|更新)(?:成|为))?\s*$/iu.test(before))
  )
}
const pathOperand = /^[\p{L}\p{M}\p{N}._$@/\\-]+(?:\.[\w-]+|[/\\]\*{0,2})$/u
// If the path tokenizer would split an instruction off this string, it
// cannot be treated as a single filename just because it lacks whitespace.
export const attachedOperation =
  /(不要改动?|禁止修改|别动|别改|勿改|不改|参考|参照|只读|仅读取|仅查看|修改|改动|修复|更新|调整|编辑|只修|只改|改|把|在)(?=[a-zA-Z_.@][\w./-]*\.)/gu
function operand(value: string, after: string) {
  if (value.search(attachedOperation) >= 0) return false
  return (
    pathOperand.test(value) ||
    (/^[\p{L}\p{M}\p{N}._$@/\\-]+$/u.test(value) && /^\s*(?:目录|文件夹|下面|里面)/u.test(after))
  )
}
function quoteEnd(text: string, start: number, close: string) {
  const open = text[start]
  let depth = 1
  for (let i = start + 1; i < text.length; i++) {
    const char = text[i]
    if (char === '\\') i++
    else if (char === close && --depth === 0) return i
    else if (char === open && open !== close) depth++
  }
  return -1
}
export function executionText(command: string) {
  const source = command.trim().normalize('NFC')
  const parts: string[] = []
  // A user may emphasize a veto with quotes. Outside copy substitutions
  // keep that wording for the veto checks only, never for granting access.
  const guards: string[] = []
  let offset = 0
  let quoted = false
  let previousCopy = false
  for (let i = 0; i < source.length; i++) {
    const open = source[i]
    const close = pairs.get(open)
    if (!close || (open === "'" && /[a-z\d]/i.test(source[i - 1] ?? ''))) continue
    const end = quoteEnd(source, i, close)
    if (end === -1) return { text: source, guard: source, quoted: false, incomplete: true }
    const before = source.slice(offset, i)
    const after = source.slice(end + 1, end + 33)
    const value = source.slice(i + 1, end).trim()
    previousCopy = isCopy(before, after, previousCopy)
    parts.push(before)
    guards.push(before)
    if (
      !previousCopy &&
      !/(?:说|原话|原文|示例|例如|比如)\s*[:：]?\s*$/u.test(before) &&
      operand(value, after)
    ) {
      parts.push(' ', value, ' ')
      guards.push(' ', value, ' ')
    } else {
      guards.push(previousCopy ? ' ' : value)
      quoted = true
      parts.push(' ')
    }
    i = end
    offset = end + 1
  }
  const text = parts.length ? (parts.join('') + source.slice(offset)).trim() : source
  const guard = guards.length ? (guards.join('') + source.slice(offset)).trim() : source
  const reportOnly =
    /^(?:用户|客户|对方|他|她|它|有人|工友)?(?:说|原文|原话|报错内容|错误提示|示例)(?:是|为)?[\s：:。]*$/u
  return { text, guard, quoted, incomplete: quoted && (!/[\p{L}\p{N}]/u.test(text) || reportOnly.test(text)) }
}
