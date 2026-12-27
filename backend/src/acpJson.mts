// A duplicate property can change the meaning of a tool name, file or decision.
// JSON.parse folds duplicate keys. Compare syntax-level members with the decoded
// tree before granting a capability. Only privileged frames need this check.
export function toolMessage(raw: string): unknown {
  const value: unknown = JSON.parse(raw)
  let keys = 0,
    quoted = false
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (c === '"') quoted = !quoted
    else if (quoted && c === '\\') i++
    else if (!quoted && c === ':') keys++
  }
  const pending = [value]
  let count = 0
  while (pending.length) {
    const item = pending.pop()
    if (item === null || typeof item !== 'object') continue
    if (++count > 8192) throw Error('ACP frame too complex')
    if (!Array.isArray(item)) keys -= Object.keys(item).length
    for (const x of Object.values(item)) if (x && typeof x === 'object') pending.push(x)
  }
  if (keys) throw Error('Ambiguous ACP frame')
  return value
}
export function objectArgument(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
