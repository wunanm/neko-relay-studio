import type { SharedFile } from '../contracts.mjs'

type Edit = { start: number; end: number; text: string; nodeId?: string }
type Change = { text: string; nodeId: string }

import { createHash } from 'node:crypto'
import type { JobState, StepSpec } from '../contracts.mjs'
import { required } from '../required.mts'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fail: (code: string, message: string, status?: number) => never = (code, message, status = 409) => {
  throw Object.assign(Error(message), { code, status })
}
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
const limit = 256 * 1024

// Compare each proposal to the same original, never to the previous contributor.
// Retain line endings. A large, ambiguous middle is one edit (conservative conflict).
function edits(a: string[], b: string[], budget: { left: number }) {
  let i = 0,
    n = a.length,
    m = b.length
  while (i < n && i < m && a[i] === b[i]) i++
  while (n > i && m > i && a[n - 1] === b[m - 1]) {
    n--
    m--
  }
  if (i === n && i === m) return []
  const width = m - i + 1,
    cells = (n - i + 1) * width
  if (i === n || i === m || cells > budget.left) return [{ start: i, end: n, text: b.slice(i, m).join('') }]
  budget.left -= cells
  const start = i,
    dp = new Uint32Array(cells)
  const at = (x: number, y: number) => (x - start) * width + y - start
  for (let x = n - 1; x >= i; x--)
    for (let y = m - 1; y >= i; y--) {
      const k = at(x, y)
      dp[k] = a[x] === b[y] ? 1 + dp[k + width + 1] : Math.max(dp[k + width], dp[k + 1])
    }
  const out = []
  let j = i
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      i++
      j++
      continue
    }
    const from = i,
      first = j
    while ((i < n || j < m) && !(i < n && j < m && a[i] === b[j])) {
      const k = at(i, j)
      if (j === m || (i < n && dp[k + width] >= dp[k + 1])) i++
      else j++
    }
    out.push({ start: from, end: i, text: b.slice(first, j).join('') })
  }
  return out
}

function apply(base: string[], from: number, to: number, patches: Edit[]) {
  let cursor = from
  const parts = []
  for (const p of patches) {
    parts.push(base.slice(cursor, p.start).join(''), p.text)
    cursor = p.end
  }
  parts.push(base.slice(cursor, to).join(''))
  return parts.join('')
}

const marker = /^[ \t]*(?:<{7}|>{7}|\|{7}|={7})[ \t]+NEKO:[a-f0-9]{16}/m
export const hasConflictMarkers = (text: string) =>
  marker.test(text) ||
  (/^[ \t]*<{7}[ \t]/m.test(text) && /^[ \t]*={7}[ \t]*\r?$/m.test(text) && /^[ \t]*>{7}[ \t]/m.test(text))

// Half-open ranges. Insertions at the same offset compete, adjacent replacements do not.
export function mergeText(
  original: string | null,
  proposals: Change[],
  key = 'local',
  decisions: { id: string; nodeId: string }[] = []
) {
  const base = lines(original ?? ''),
    changes: (Edit & Change)[] = [],
    budget = { left: 2_000_000 }
  for (const { nodeId, text } of proposals) {
    if (typeof text !== 'string') fail('MERGE_INPUT_MISSING', '缺少成员原始文件。')
    const patch = original == null ? [{ start: 0, end: 0, text }] : edits(base, lines(text), budget)
    function processE(e: Edit) {
      // A same-length replacement can share just one changed line with another
      // author. Keep its other lines even when that overlapping line is rejected.
      const replacement = lines(e.text)
      if (e.end - e.start === replacement.length && replacement.length > 1 && replacement.length <= 256) {
        for (const [i, text] of replacement.entries())
          changes.push({ start: e.start + i, end: e.start + i + 1, text, nodeId })
      } else changes.push({ ...e, nodeId })
    }
    for (const e of patch) {
      processE(e)
    }
    if (changes.length > 1024) {
      changes.length = 0
      for (const v of proposals) if (v.text !== original) changes.push({ start: 0, end: base.length, ...v })
      break
    }
  }
  changes.sort((a, b) => a.start - b.start || a.end - b.end)
  const groups: { start: number; end: number; edits: (Edit & Change)[] }[] = []
  function processE2(e: Edit & Change) {
    const last = groups.at(-1)
    if (last && (e.start < last.end || (e.start === last.start && e.end === last.end))) {
      last.end = Math.max(last.end, e.end)
      last.edits.push(e)
    } else groups.push({ start: e.start, end: e.end, edits: [e] })
  }
  for (const e of changes) {
    processE2(e)
  }
  const conflicts = [],
    selected = [],
    choices = new Map(decisions.map((d) => [d.id, d.nodeId]))
  for (const { start, end, edits } of groups) {
    const byId = new Map<string, Edit[]>()
    for (const edit of edits) {
      if (!byId.has(edit.nodeId)) byId.set(edit.nodeId, [])
      required(byId.get(edit.nodeId), 'patch list').push(edit)
    }
    const options = [...byId].map(([nodeId, patches]) => ({ nodeId, text: apply(base, start, end, patches) }))
    let text = options[0].text
    if (options.some((v) => v.text !== text)) {
      const before = base.slice(start, end).join('')
      const id = digest([key, start, end, before, options])
      const chosen = options.find((v) => v.nodeId === choices.get(id))
      if (chosen) text = chosen.text
      else {
        conflicts.push({ id, start, end, before, options })
        const tag = ` NEKO:${id.slice(0, 16)}`
        const block = (label: string, value: string) =>
          `${label + tag}\n${value}${value.endsWith('\n') ? '' : '\n'}`
        text =
          options.map((v, i) => block(i ? '=======' : '<<<<<<<', v.text)).join('') +
          block('|||||||', before) +
          '>>>>>>>' +
          tag +
          '\n'
      }
    }
    selected.push({ start, end, text })
  }
  return { text: apply(base, 0, base.length, selected), conflicts }
}

// A shared file has independent B0 authors and optionally one explicitly authorised
// downstream integrator. No consumer may observe a partial set of proposals.
export function sharedFiles(nodes: StepSpec[], paths: string[]) {
  const ancestors = new Map()
  for (const n of nodes) {
    const all = new Set(n.dependsOn)
    for (const id of n.dependsOn) for (const p of ancestors.get(id)) all.add(p)
    ancestors.set(n.id, all)
  }
  const groups = []
  for (const file of paths) {
    const owners = nodes.filter((n) => n.writeScope.includes(file))
    if (owners.length < 2) continue
    const last = required(owners.at(-1), 'last')
    const resolver =
      last.duty === 'integrator' && owners.slice(0, -1).every((n) => ancestors.get(last.id).has(n.id))
        ? last.id
        : undefined
    const writers = owners.map((n) => n.id).filter((id) => id !== resolver)
    for (const n of nodes) {
      const seen = writers.filter((id) => ancestors.get(n.id).has(id))
      if (seen.length && resolver && n.id !== resolver && !ancestors.get(n.id).has(resolver))
        fail('INVALID_DEPENDENCY', '共享文件的下游必须依赖集成步骤。', 400)
      if (seen.length && seen.length !== writers.length)
        fail('INVALID_DEPENDENCY', '同文件作者须并行，下游必须依赖该文件的全部作者。', 400)
    }
    groups.push({ file, writers, ...(resolver && { resolver }) })
  }
  return groups
}

export const sharedWriter = (s: { project?: { shared?: { file: string }[] } }, n: StepSpec) =>
  s.project?.shared?.some((g) => n.writeScope.includes(g.file))

// Both copies must refer to the same settled attempt on restart and before write-back.
export function verifyContributors(
  s: JobState,
  hash: (value: { files: Record<string, string | null> }) => string
) {
  const groups: { file: string; writers: (string | undefined)[]; resolver?: string }[] = [
    ...(s.project?.shared ?? []),
  ]
  for (const op of s.project?.fileOps ?? [])
    groups.push({ file: op.from, writers: [op.owner], resolver: op.resolver })
  for (const g of groups) {
    const op = s.project?.fileOps?.find((o) => o.from === g.file)
    for (const id of [...g.writers, g.resolver]) {
      if (!id || s.nodeStates[id]?.status !== 'succeeded') continue
      const attempt = s.attempts.find(
        (a) => a.id === s.nodeStates[id].currentAttemptId && a.nodeId === id && a.status === 'succeeded'
      )
      const output = s.outputs?.[id]
      if (!attempt?.files || !output?.files) fail('MERGE_INPUT_MISSING', '共享文件的成果与原检查点不一致。')
      const value = attempt.files[g.file]
      const authorised = op && (id === op.owner || id === op.resolver)
      const valid =
        authorised && value === null
          ? !op.to || typeof attempt.files[op.to] === 'string'
          : typeof value === 'string' && (!authorised || (!op.to && id === op.resolver))
      if (
        !valid ||
        hash({ files: attempt.files }) !== attempt.resultHash ||
        hash({ ...output, files: output.files }) !== attempt.resultHash
      )
        fail('MERGE_INPUT_MISSING', '共享文件的成果与原检查点不一致。')
    }
  }
}

// Removing a file is distinct from replacing its contents with an empty string.
// An unchanged peer does not veto removal. A real edit requires a whole-file choice.
export function deleteConflict(
  base: string | null,
  variants: { text: string | null; nodeId: string }[],
  key: string,
  decisions: { id: string; nodeId: string }[]
) {
  const options = variants.filter((v) => v.text !== base)
  if (options.every((v) => v.text === null)) return { text: null, conflicts: [] }
  const id = digest([key, 'delete-edit', options])
  const pick = options.find((v) => v.nodeId === decisions.find((d) => d.id === id)?.nodeId)
  if (pick) return { text: pick.text, conflicts: [] }
  const tag = ` NEKO:${id.slice(0, 16)}`
  const block = (label: string, text: string | null) =>
    label + tag + (text === null ? ' DELETE\n' : `\n${text}${text.endsWith('\n') ? '' : '\n'}`)
  const text =
    options.map((v, i) => block(i ? '=======' : '<<<<<<<', v.text)).join('') +
    block('|||||||', base) +
    '>>>>>>>' +
    tag +
    '\n'
  return { text, conflicts: [{ id, start: 0, end: lines(base ?? '').length, before: base, options }] }
}

function inputs(s: JobState, g: SharedFile) {
  const { file, writers } = g
  const base = Object.hasOwn(s.project.source, file) ? s.project.source[file] : null
  const op = s.project.fileOps?.find((o) => o.from === file)
  const variants = writers.map((nodeId) => {
    const moved = op?.owner === nodeId && op.to
    const files = s.outputs[nodeId]?.files
    const text = files?.[moved || file]
    if (
      (moved && files?.[file] !== null) ||
      (typeof text !== 'string' && !(text === null && op?.kind === 'delete' && op.owner === nodeId))
    )
      fail('MERGE_INPUT_MISSING', '成员的文件变更不符合计划。')
    return { nodeId, text }
  })
  const key = digest([s.planHash, file, base, variants])
  return { file, op, writers, base, variants, key }
}

// Construct only validated, complete independent pairs. Renames, deletes and
// multi-author edits retain the existing per-hunk review model.
export function pendingGitMerges(s: JobState) {
  if (s.status !== 'running' || s.blockedReason || s.invocations.some((c) => c.status === 'running'))
    return []
  return (s.project?.shared ?? []).flatMap((group) => {
    if (
      group.writers.length !== 2 ||
      !group.writers.every((id: string) => s.nodeStates[id].status === 'succeeded')
    )
      return []
    const { file, op, base, variants, key } = inputs(s, group)
    if (
      op ||
      s.gitMerges?.some((m) => m.key === key) ||
      s.integration?.some((m) => m.key === key) ||
      s.mergeDecisions?.some((d) => d.key === key)
    )
      return []
    const left = variants[0].text,
      right = variants[1].text
    if (left === null || right === null) return []
    return [{ file, key, base, left, right }]
  })
}

function calculate(s: JobState, g: SharedFile) {
  const { file, op, writers, base, variants, key } = inputs(s, g)
  const candidate = s.gitMerges?.find((row) => row.key === key && row.file === file)
  const decisions = s.mergeDecisions?.filter((d) => d.key === key) ?? []
  const merged =
    typeof candidate?.text === 'string' && !decisions.length
      ? { text: candidate.text, conflicts: [] }
      : variants.every((v): v is Change => typeof v.text === 'string')
        ? mergeText(base, variants, key, decisions)
        : deleteConflict(base, variants, key, decisions)
  return { ...merged, key, file, to: op?.to, writers, resolver: g.resolver, manual: decisions.length }
}

const requiresChoice = (s: { escalatedMerges?: string[] }, r: { resolver: unknown; key: string }) =>
  !r.resolver || s.escalatedMerges?.includes(r.key)
function conflictSet(s: JobState, rows: ReturnType<typeof calculate>[]) {
  const files = rows
    .filter((r) => r.conflicts.length && requiresChoice(s, r))
    .map(({ file, key, conflicts }) => ({ file, key, conflicts }))
  return files.length ? { id: digest([s.planHash, files]), files } : undefined
}

// Called at a settled wave boundary, inside the task transaction. No member's
// output or workspace is modified by preparing an integration candidate.
export function integrate(s: JobState) {
  const groups = s.project?.shared
  if (!groups) return
  const done = (id: string) => s.nodeStates[id].status === 'succeeded'
  const rows = []
  for (const g of groups) {
    if (!g.writers.every(done)) continue
    const row = calculate(s, g)
    const resolved = g.resolver && done(g.resolver)
    if (resolved && g.resolver)
      row.text = required(s.outputs[g.resolver].files, 'resolved files')[row.to ?? g.file]
    if (row.text === null && s.project.fileOps?.some((o) => o.kind === 'delete' && o.from === g.file)) {
      rows.push(row)
      continue
    }
    if (typeof row.text !== 'string' || (hasConflictMarkers(row.text) && (!row.conflicts.length || resolved)))
      fail('MERGE_UNRESOLVED', '合并结果中仍有冲突标记。')
    if ((!row.conflicts.length || resolved) && Buffer.byteLength(row.text) > limit)
      fail('INVALID_SOURCE', '合并文件超出交付上限。')
    rows.push(row)
  }
  s.integration = rows.map(({ key, file, writers, resolver, manual, text, conflicts }) => ({
    key,
    file,
    writers,
    resolver,
    manual,
    conflicts: conflicts.length,
    status:
      resolver && done(resolver)
        ? 'integrated'
        : conflicts.length
          ? requiresChoice(s, { key, resolver })
            ? 'conflict'
            : 'delegated'
          : manual
            ? 'resolved'
            : 'merged',
    digest: digest(text),
    ...(s.gitMerges?.some((row) => row.key === key) && {
      strategy: s.gitMerges.some((row) => row.key === key && row.conflict)
        ? 'git-conflict'
        : 'git-merge-tree',
    }),
  }))
  s.mergePending = conflictSet(s, rows)
  if (s.mergePending) {
    Reflect.deleteProperty(s, 'documents')
    delete s.subjectHash
    return { ...s, status: 'blocked', blockedReason: 'MERGE_CONFLICT' }
  }
}

export function resolveMerge(
  s: JobState,
  input: { conflictId: string; choices: { id: string; nodeId: string }[] },
  now?: string
) {
  if (
    s.status !== 'blocked' ||
    s.blockedReason !== 'MERGE_CONFLICT' ||
    !s.mergePending ||
    s.invocations.some((c) => ['running', 'pending', 'unknown', 'cancel_requested'].includes(c.status))
  )
    fail('ORCHESTRATION_CONFLICT', '任务不在待裁决状态。')
  const pending = conflictSet(
    s,
    s.project.shared
      .filter((g) => g.writers.every((id: string) => s.nodeStates[id].status === 'succeeded'))
      .map((g) => calculate(s, g))
  )
  if (
    !pending ||
    pending.id !== required(s.mergePending, 's.mergePending').id ||
    pending.id !== input.conflictId
  )
    fail('ORCHESTRATION_CONFLICT', '冲突版本已变化。')
  const items = required(pending, 'pending').files.flatMap((f) =>
    f.conflicts.map((c) => ({ ...c, file: f.file, key: f.key }))
  )
  if (!Array.isArray(input.choices) || input.choices.length !== items.length)
    fail('INVALID_RESOLUTION', '请逐项选择冲突处理方式。', 400)
  const selected = new Map(input.choices.map((c) => [c?.id, c?.nodeId]))
  const records = items.map(
    ({
      file,
      key,
      id,
      options,
    }: {
      file: string
      key: string
      id: string
      options: { nodeId: string }[]
    }) => {
      const nodeId = selected.get(id)
      if (!nodeId || !options.some((o) => o.nodeId === nodeId))
        fail('INVALID_RESOLUTION', '选择与当前冲突不符。', 400)
      return { file, key, id, nodeId, at: now, actor: 'desktop', planVersion: s.planVersion }
    }
  )
  s.mergeDecisions = [...(s.mergeDecisions ?? []), ...records]
  s.decisions.push({
    kind: 'merge',
    at: now,
    conflictId: required(pending, 'pending').id,
    actor: 'desktop',
    count: items.length,
  })
  s.status = 'running'
  delete s.blockedReason
  integrate(s)
  return s
}

// Read the same result in a dependent workspace, a review, a rollback and delivery.
export function integratedFiles(s: JobState, ids: { has: (arg1: string) => unknown }) {
  const files = Object.create(null)
  for (const n of s.plan.nodes)
    if (ids.has(n.id) && n.writeScope.length) Object.assign(files, s.outputs?.[n.id]?.files)
  for (const g of s.project?.shared ?? []) {
    if (!g.writers.some((id: string) => ids.has(id))) continue
    if (!g.writers.every((id: string) => ids.has(id))) fail('MERGE_INPUT_MISSING', '上游变更未收齐。')
    if (g.resolver && ids.has(g.resolver)) continue
    const result = calculate(s, g)
    if (result.conflicts.length && requiresChoice(s, result)) fail('MERGE_UNRESOLVED', '上游冲突尚未裁决。')
    if (result.to) files[g.file] = null
    files[result.to ?? g.file] = result.text
  }
  return files
}
