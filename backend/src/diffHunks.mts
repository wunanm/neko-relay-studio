type Hunk = {
  header: string
  lines: {
    type: 'add' | 'del' | 'context'
    oldLine: number | null
    newLine: number | null
    content: string
  }[]
}
export function createFileDiff(relativePath: string, status: string) {
  return {
    path: relativePath,
    status,
    additions: 0,
    deletions: 0,
    hunks: [] as Hunk[],
  }
}

export function parseUnifiedPatch(relativePath: string, status: string, patch: string) {
  const file = createFileDiff(relativePath, status)

  let hunk: Hunk | null = null
  let oldLine = 0
  let newLine = 0

  for (const rawLine of patch.split('\n')) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(rawLine)

    if (match) {
      oldLine = Number(match[1])
      newLine = Number(match[3])

      hunk = {
        header: rawLine.replace(/\r$/, ''),
        lines: [],
      }

      file.hunks.push(hunk)
      continue
    }

    if (!hunk) {
      continue
    }

    if (rawLine.startsWith('\\ No newline at end of file')) {
      continue
    }

    const prefix = rawLine[0]
    const content = rawLine.slice(1).replace(/\r$/, '')

    if (prefix === '+') {
      hunk.lines.push({
        type: 'add',
        oldLine: null,
        newLine,
        content,
      })

      file.additions += 1
      newLine += 1
    } else if (prefix === '-') {
      hunk.lines.push({
        type: 'del',
        oldLine,
        newLine: null,
        content,
      })

      file.deletions += 1
      oldLine += 1
    } else if (prefix === ' ') {
      hunk.lines.push({
        type: 'context',
        oldLine,
        newLine,
        content,
      })

      oldLine += 1
      newLine += 1
    }
  }

  return file
}
