export function proxyPort(value: unknown) {
  if (value == null || value === '' || value === 0) return 0
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535)
    throw Object.assign(Error('代理端口应在 1–65535 之间'), { status: 400 })
  return value
}
