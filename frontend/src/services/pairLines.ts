import type { DiffFile, DiffLine } from '../types/relay'
export type Pair = { old?: DiffLine; new?: DiffLine; header?: string; note?: string }

// A replacement consumes two runs. Keep padding out of the line-number space.
export function pairLines(file: DiffFile) {
  const rows: Pair[] = []
  const changes: number[] = []
  for (const h of file.hunks) {
    rows.push({ header: h.header })
    let left: DiffLine[] = [],
      right: DiffLine[] = []
    const flush = () => {
      if (!left.length && !right.length) return
      changes.push(rows.length)
      for (let i = 0; i < Math.max(left.length, right.length); i++) rows.push({ old: left[i], new: right[i] })
      left = []
      right = []
    }
    for (const line of h.lines) {
      if (line.type === 'del') left.push(line)
      else if (line.type === 'add') right.push(line)
      else if (line.oldLine == null && line.newLine == null) {
        const last = right.at(-1) ?? left.at(-1)
        if (last) {
          const list = right.length ? right : left
          list[list.length - 1] = { ...last, noNewline: true }
        } else rows.push({ note: line.content })
      } else {
        flush()
        rows.push({ old: line, new: line })
      }
    }
    flush()
  }
  return { rows, changes }
}

export function difference(a: string, b: string) {
  let start = 0,
    end = 0
  const min = Math.min(a.length, b.length)
  while (start < min && a[start] === b[start]) start++
  while (end < min - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  return [a.slice(0, start), a.slice(start, a.length - end), a.slice(a.length - end)]
}
