export function storedText(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('存储内容不是文本，无法继续读取。')
  return value
}
// Narrow only when a value is required for the operation at the call site.
// Never supply a default identity, permission or command after a failed lookup.
export function required<T>(value: T, label: string): NonNullable<T> {
  if (value === null || value === undefined) throw new Error(`缺少必要数据 ${label}`)
  return value
}
