export const paths = (value: string) =>
  value
    .split(/[，,\n]/)
    .map((p) => p.trim())
    .filter(Boolean)

export function operations(value: string) {
  return value
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((line) => {
      const path = (s: string) => s.trim().replaceAll('\\', '/')
      if (line.startsWith('- ')) return { kind: 'delete', from: path(line.slice(2)) }
      const [from, to = '', ...rest] = line.split('->').map(path)
      if (from.endsWith('/') && to.endsWith('/'))
        return { kind: 'directory', from: from.slice(0, -1), to: rest.length ? '' : to.slice(0, -1) }
      return { kind: 'rename', from, to: rest.length ? '' : to }
    })
}
