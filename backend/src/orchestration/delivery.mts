// Counts use Unicode code points, including whitespace and punctuation.
// Only explicitly delimited source strings are measured. Nothing here
// interprets a free-form user request as a constraint.
export const chars = (text: string) => Array.from(text).length
export function literals(goal: string) {
  const values = new Set<string>()
  for (const m of goal.matchAll(/「([^「」\r\n]{1,180})」|“([^“”\r\n]{1,180})”|"([^"\r\n]{1,180})"/gu)) {
    values.add(m[1] ?? m[2] ?? m[3])
    if (values.size === 4) break
  }
  return [...values].map((value) => ({ value, count: chars(value) }))
}

export function inspectDelivery(text: string, name: string, goal: string, format: string, maxChars?: number) {
  // Only the actual author's standalone label can be presentation metadata.
  // Never rewrite another speaker, an explicitly quoted label or a dialogue.
  let body = text
  if (
    name &&
    format !== 'json' &&
    !goal.includes(`${name}：`) &&
    !goal.includes(`${name}:`) &&
    !/\n[^\n]{1,24}[:：]/u.test(text)
  ) {
    for (const label of [name, `**${name}**`, `【${name}】`]) {
      for (const colon of ['：', ':']) {
        const prefix = label + colon
        if (text.startsWith(prefix) && !goal.includes(prefix)) body = text.slice(prefix.length).trimStart()
      }
    }
  }
  if (name && format !== 'json' && !goal.includes(name)) {
    for (const suffix of [`\n——${name}`, `\n— ${name}`, `\n-- ${name}`]) {
      if (body.endsWith(suffix)) body = body.slice(0, -suffix.length).trimEnd()
    }
  }
  const count = chars(body)
  let issue = ''
  if (!body || /^NEKO_[A-Z_]+/m.test(body)) issue = '请交付有效正文，不能只有署名或控制指令'
  else if (maxChars && count > maxChars) issue = `正文 ${count} 字符，超过 ${maxChars} 字符上限，需要修改`
  else if (format === 'line' && /[\r\n\u2028\u2029]/u.test(body)) issue = '只允许一行正文，请移除换行'
  else if (format === 'json') {
    try {
      JSON.parse(body)
    } catch {
      issue = '正文不是有效 JSON，请只交付可解析的 JSON'
    }
  }
  return { body, count, issue, changed: body !== text }
}
