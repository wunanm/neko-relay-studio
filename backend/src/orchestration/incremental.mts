import { lstat, open } from 'node:fs/promises'
import type { JobRecord, JobState } from '../contracts.mjs'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { statOrNull } from '../workspaceFiles.mts'
import { checkOperations } from './fileOps.mts'
import { deleteConflict, hasConflictMarkers, mergeText } from './merge.mts'
import { byteLimit, reviewBatches, singleFileLimit } from './reviewBatches.mts'
import { fail, hash } from './taskDefinition.mts'
import { mergeCandidateTrees } from './workspace/gitMerge.mts'
import { sha256 } from './workspace/manifest.mts'
import { localDirectory } from './workspace/policy.mts'

type Options = { protectedPaths?: string[]; includeOutputs?: string[] }
type Choice = { id: string; nodeId: string }
type Row = { file: string; base: string | null; left: string | null; right: string | null }
export type Revision = { file: string; before: string | null; after: string | null }
export type WritebackReview = { digest: string; subjectHash: string; choices: Choice[] }

export const digest = (value: string | null) => (value === null ? null : sha256(value))
const invalid = (file: string): never =>
  fail(409, 'INCOMPLETE_DELIVERY', `交付超出授权或基线缺失，请核对 ${file}`)

export async function workspaceIdentity(root: string) {
  const physical = await localDirectory(root)
  const { dev, ino } = await lstat(physical, { bigint: true })
  return hash([physical, String(dev), String(ino)])
}

// Derive T from approved bytes, never from request paths or a directory diff.
export function writeTargets(state: JobState) {
  const { project, documents, plan } = state
  checkOperations(project, documents)
  const scope = new Set(plan?.nodes.flatMap((n) => n.writeScope))
  for (const extra of project.reviewedExtras ?? []) scope.add(extra.path)
  const targets = []
  for (const file of project.files) {
    if (!Object.hasOwn(project.baseline, file) || !Object.hasOwn(documents, file)) invalid(file)
    const base = Object.hasOwn(project.source, file) ? project.source[file] : null
    const right = documents[file]
    if (digest(base) !== project.baseline[file]) invalid(file)
    if (right === base) continue
    if (plan && !scope.has(file)) invalid(file)
    targets.push({ file, base, right })
  }
  return targets
}

async function diskText(root: string, file: string, options: Options) {
  const { absolute } = await validateWorkspaceFile(root, file, options)
  const info = await statOrNull(absolute)
  if (!info) return null
  const changed = (): never => fail(409, 'WORKSPACE_CHANGED', `核对时文件发生变化，请刷新 ${file}`)
  if (!info.isFile() || info.nlink !== 1) changed()
  if (info.size > singleFileLimit) fail(409, 'INVALID_SOURCE', `文件超过 256 KiB，请先核对 ${file}`)
  const handle = await open(absolute, 'r')
  try {
    const current = await handle.stat()
    if (
      current.ino !== info.ino ||
      current.dev !== info.dev ||
      current.size !== info.size ||
      current.nlink !== 1
    )
      changed()
    await validateWorkspaceFile(root, file, options)
    const content = await handle.readFile()
    const end = await lstat(absolute)
    if (
      end.ino !== current.ino ||
      end.dev !== current.dev ||
      end.nlink !== 1 ||
      content.length !== current.size
    )
      changed()
    const value = content.toString('utf8')
    if (content.includes(0) || !Buffer.from(value).equals(content))
      fail(409, 'INVALID_SOURCE', `外部修改不是 UTF-8 文本，请先核对 ${file}`)
    return value
  } finally {
    await handle.close()
  }
}

function checkChoices(
  choices: unknown,
  conflicts: { id: string; options: { nodeId: string }[] }[]
): asserts choices is Choice[] {
  const valid = new Map(conflicts.map((h) => [h.id, h.options]))
  if (
    !Array.isArray(choices) ||
    choices.length !== conflicts.length ||
    choices.some((c) => !valid.get(c?.id)?.some((v) => v.nodeId === c?.nodeId) || !valid.delete(c.id))
  )
    fail(409, 'WRITEBACK_REVIEW_REQUIRED', '冲突段已变化，请重新选择保留的内容。')
}

function mergeRow(row: Row, git: Map<string, string>, choices: Choice[] = []) {
  const { file, base, left, right } = row
  if (left === right) return { text: left, conflicts: [] }
  const text = git.get(file)
  if (text !== undefined) return { text, conflicts: [] }
  const key = hash([file, base, left, right])
  if (left === null || right === null)
    return deleteConflict(
      base,
      [
        { nodeId: 'disk', text: left },
        { nodeId: 'agent', text: right },
      ],
      key,
      choices
    )
  return mergeText(
    base,
    [
      { nodeId: 'disk', text: left },
      { nodeId: 'agent', text: right },
    ],
    key,
    choices
  )
}

export async function inspectTargets(task: JobRecord, options: Options) {
  const { project, planning } = task.orchestration
  if (
    project.workspaceIdentity &&
    (await workspaceIdentity(task.workspacePath)) !== project.workspaceIdentity
  )
    fail(409, 'WORKSPACE_CHANGED', '项目目录已更换，请重新选择并授权。')
  const targets = writeTargets(task.orchestration)
  const rows: Row[] = []
  let bytes = 0
  for (const target of targets) {
    const { file, base } = target
    const left = await diskText(task.workspacePath, file, options)
    bytes += Buffer.byteLength(left ?? '')
    if (bytes > byteLimit(planning?.batchReview))
      fail(409, 'INVALID_SOURCE', '外部修改超过本次文件总大小限制。')
    if (left === base) continue
    if (
      project.reviewedExtras?.some((item) => item.path === file) ||
      project.fileOps?.some((op) => op.to === file)
    )
      fail(409, 'WORKSPACE_CHANGED', `补充文件或移动目标已变化，请先核对 ${file}`)
    rows.push({ ...target, left })
  }
  return { targets, rows }
}

export function projectedState(state: JobState, revisions: Revision[]) {
  const source = { ...state.project.source }
  const baseline = { ...state.project.baseline }
  const documents = { ...state.documents }
  for (const { file, before, after } of revisions) {
    baseline[file] = digest(before)
    if (before === null) delete source[file]
    else source[file] = before
    Object.assign(documents, { [file]: after })
  }
  return { ...state, documents, project: { ...state.project, source, baseline } }
}

// Bind every accepted hunk and both disk versions to this task revision. The WAL
// can independently check the same receipt after an interrupted installation.
export function writebackReceipt(task: JobRecord, revisions: Revision[], choices: Choice[]) {
  const subjectHash = hash(projectedState(task.orchestration, revisions).documents)
  const receipt = hash([task.id, task.updatedAt, task.orchestration.subjectHash, revisions, choices])
  return { subjectHash, digest: receipt, choices }
}

export async function previewWriteback(
  task: JobRecord,
  options: Options,
  decisions?: unknown,
  expectedDisk?: unknown
) {
  const { targets, rows } = await inspectTargets(task, options)
  if (!rows.length) {
    if (expectedDisk !== undefined)
      fail(409, 'WRITEBACK_REVIEW_REQUIRED', '磁盘文件已变化，请刷新后重新核对。')
    return { targets }
  }
  const state = task.orchestration
  const moves = new Map<string, string>()
  for (const row of rows) {
    const to = state.project.fileOps?.find((op) => op.from === row.file)?.to
    if (!to) continue
    if (row.left === null) fail(409, 'WORKSPACE_CHANGED', `移动源已消失，请先核对 ${row.file}`)
    moves.set(row.file, to)
    row.right = state.documents[to]
  }
  const pairs = rows.flatMap(({ file, base, left, right }) =>
    left !== null && right !== null && left !== right ? [{ file, key: file, base, left, right }] : []
  )
  const result = await mergeCandidateTrees(task.workspacePath, pairs)
  const git = new Map(result.flatMap((row) => ('text' in row ? [[row.file, row.text] as const] : [])))
  const merged = rows.map((row) => ({ row, ...mergeRow(row, git) }))
  const pending = merged
    .filter((m) => m.conflicts.length)
    .map(({ row, conflicts }) => ({ file: row.file, conflicts }))
  const conflicts = pending.flatMap((m) => m.conflicts)
  const diskHash = hash([task.id, task.updatedAt, state.subjectHash, rows])
  if (expectedDisk !== undefined && expectedDisk !== diskHash)
    fail(409, 'WRITEBACK_REVIEW_REQUIRED', '文件再次变化，请刷新后重新核对。')
  if (conflicts.length && decisions === undefined) return { targets, pending, diskHash }
  const choices = decisions ?? []
  checkChoices(choices, conflicts)
  const revisions: Revision[] = []
  for (const { row, text, conflicts } of merged) {
    const after = conflicts.length ? mergeRow(row, git, choices).text : text
    const to = moves.get(row.file)
    if (after !== null && (hasConflictMarkers(after) || Buffer.byteLength(after) > singleFileLimit))
      fail(409, 'INVALID_SOURCE', `合并后仍含冲突标记或超过文件大小限制，请核对 ${row.file}`)
    revisions.push({ file: row.file, before: row.left, after: to ? null : after })
    if (to) revisions.push({ file: to, before: null, after })
  }
  const final = projectedState(state, revisions)
  if (
    Object.values(final.documents).reduce((bytes, value) => bytes + Buffer.byteLength(value ?? ''), 0) >
    byteLimit(state.planning?.batchReview)
  )
    fail(409, 'INVALID_SOURCE', '合并结果超过本次文件总大小限制。')
  const review = writebackReceipt(task, revisions, choices)
  const batches = reviewBatches(final)
  if (batches === null) fail(409, 'INVALID_SOURCE', '合并结果超出分批审阅范围。')
  return { targets, review, revisions, diskHash, batches }
}

export function verifiedReceipt(task: JobRecord, revisions: Revision[], review: WritebackReview | undefined) {
  if (!review || !Array.isArray(review.choices)) return false
  const actual = writebackReceipt(task, revisions, review.choices)
  return review.digest === actual.digest && review.subjectHash === actual.subjectHash
}

export function recordWriteback(
  state: JobState,
  revisions: Revision[],
  review: WritebackReview,
  now: string
) {
  const previous = state.subjectHash
  const final = projectedState(state, revisions)
  state.documents = final.documents
  state.subjectHash = review.subjectHash
  state.project = {
    ...state.project,
    writebackSource: Object.fromEntries(revisions.map((r) => [r.file, r.before])),
  }
  if (state.planning?.batchReview) state.reviewBatches = reviewBatches(final) ?? undefined
  state.decisions.push({
    kind: 'externalMerge',
    actor: 'desktop',
    at: now,
    previousSubjectHash: previous,
    ...review,
    files: revisions.map((v) => ({ file: v.file, before: digest(v.before), after: digest(v.after) })),
  })
  // Preserve the original evidence and its subject. Only the manual decision
  // covers the final bytes; no test was rerun against them.
  const approval = state.approvals.at(-1)
  if (approval)
    Object.assign(approval, {
      candidateHash: previous,
      subjectHash: review.subjectHash,
      writebackDigest: review.digest,
    })
}
