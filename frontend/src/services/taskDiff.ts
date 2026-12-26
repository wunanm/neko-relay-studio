import { structuredPatch } from 'diff'
import { presentFiles, type Task } from './core'
import type { DiffFile, DiffLine, DiffReport } from '../types/relay'

// The comparison for a repair uses the previous attempt of the same step.
// A parallel competitor's candidate is never a baseline for another member.
export function attemptSnapshot(state: Task['orchestration'], id: string, member: string) {
  const { project, attempts } = state
  if (!project) return
  const index = attempts.findIndex((a) => a.id === id && a.files)
  if (index >= 0) {
    const attempt = attempts[index]
    const prev = attempts
      .slice(0, index)
      .reverse()
      .find((a) => a.nodeId === attempt.nodeId && a.planVersion === attempt.planVersion && a.files)
    const revision = state.replans?.find((r) => r.fromVersion + 1 === attempt.planVersion)
    const source = presentFiles({ ...project.source, ...revision?.previous, ...prev?.files })
    for (const path of revision?.changed ?? [])
      if (!Object.hasOwn(prev?.files ?? {}, path)) {
        if (project.source && Object.hasOwn(project.source, path)) source[path] = project.source[path]
        else delete source[path]
      }
    return { ...state, project: { ...project, source }, documents: attempt.files }
  }
  if (!member) return state
  const documents = Object.fromEntries(
    Object.entries(state.documents ?? {}).filter(([path, text]) => {
      const writer = attempts
        .slice()
        .reverse()
        .find((a) => a.files?.[path] === text && (!state.winner || a.nodeId === state.winner))
      if (writer) return writer.agentId === member
      return state.plan?.nodes.some(
        (n) =>
          n.writeScope.includes(path) &&
          (state.handoffs?.[n.id]?.to ?? state.assignments?.[n.id] ?? n.selection?.pinned) === member
      )
    })
  )
  return { ...state, documents }
}

// Use the accepted snapshot even when the working directory has moved on.
export function taskDiff(state: {
  project?: { source?: Record<string, string> }
  documents?: Record<string, string | null>
}): DiffReport {
  const original = state.project?.source
  const files: DiffFile[] = []
  let additions = 0,
    deletions = 0
  if (!original)
    return { isGitRepo: false, branch: null, files, summary: { filesChanged: 0, additions, deletions } }
  for (const [path, content] of Object.entries(state.documents ?? {})) {
    const added = !Object.hasOwn(original, path)
    if (added && content === null) continue
    const after = content ?? ''
    const resolveBefore = () => (added ? '' : original[path])
    const before = resolveBefore()
    if (!added && before === content) continue
    const patch = structuredPatch(path, path, before, after, undefined, undefined, {
      context: 4,
      maxEditLength: 3000,
    })
    const resolveFile = (): DiffFile => ({
      path,
      status: content === null ? 'D' : added ? 'A' : 'M',
      additions: 0,
      deletions: 0,
      hunks: [],
    })
    const file: DiffFile = resolveFile()
    // Large rewrites are rendered as replacement blocks instead of blocking the UI.
    const lines = (value: string, prefix: string) =>
      value
        ? [
            ...value
              .replace(/\n$/, '')
              .split('\n')
              .map((l) => prefix + l),
            ...(value.endsWith('\n') ? [] : ['\\ No newline at end of file']),
          ]
        : []
    const hunks = patch?.hunks ?? [
      { oldStart: 1, newStart: 1, lines: [...lines(before, '-'), ...lines(after, '+')] },
    ]
    for (const h of hunks) {
      let oldLine = h.oldStart,
        newLine = h.newStart
      const changes: DiffLine[] = []
      for (const line of h.lines) {
        const content = line.slice(1)
        if (line[0] === '+') {
          changes.push({ type: 'add', oldLine: null, newLine: newLine++, content })
          file.additions++
        } else if (line[0] === '-') {
          changes.push({ type: 'del', oldLine: oldLine++, newLine: null, content })
          file.deletions++
        } else if (line[0] === ' ') {
          changes.push({ type: 'context', oldLine: oldLine++, newLine: newLine++, content })
        } else if (line.startsWith('\\')) {
          changes.push({ type: 'context', oldLine: null, newLine: null, content: '行尾无换行符' })
        }
      }
      const resolveHeaderPatchH = () => ({
        header: patch ? `@@ -${h.oldStart} +${h.newStart} @@` : '整段替换',
        lines: changes,
      })
      file.hunks.push(resolveHeaderPatchH())
    }
    additions += file.additions
    deletions += file.deletions
    files.push(file)
  }
  return {
    isGitRepo: false,
    branch: null,
    files,
    summary: { filesChanged: files.length, additions, deletions },
  }
}
