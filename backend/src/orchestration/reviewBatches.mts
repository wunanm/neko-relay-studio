import type { JobState } from '../contracts.mjs'
import { createHash } from 'node:crypto'

import { singleFileLimit } from '../workspaceFilePolicy.mts'
export { singleFileLimit } from '../workspaceFilePolicy.mts'
export const pathLimit = (batches: boolean | { paths: number; kib: number }) => (batches ? 96 : 32)
export const byteLimit = (batches: boolean | { paths: number; kib: number }) =>
  batches ? 1024 * 1024 : singleFileLimit

export function reviewSettings(input?: import('../contracts.mjs').DraftInput['planning']) {
  const b = input?.batchReview
  if (!input || b === undefined) return
  if (
    Boolean(input.native) === Boolean(input.exploration) ||
    !input.engineering ||
    input.textOnly ||
    !Number.isSafeInteger(b?.paths) ||
    b.paths < 1 ||
    b.paths > 64 ||
    !Number.isSafeInteger(b?.kib) ||
    b.kib < 16 ||
    b.kib > 512
  )
    throw Object.assign(Error('分批审阅仅用于原生工程或开放检索。每批可设 1–64 个文件、16–512 KiB。'), {
      code: 'INVALID_REVIEW_LIMIT',
      status: 400,
    })
  return { paths: b.paths, kib: b.kib }
}
const digest = (value: (string | number | (string | null)[][])[]) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function reviewBatches(s: JobState) {
  const settings = s.planning?.batchReview
  if (!settings || !s.documents || !s.project) return
  const files = Object.keys(s.documents).sort()
  if (
    files.length > pathLimit(settings) ||
    files.length !== s.project.files.length ||
    !s.project.files.every((f) => Object.hasOwn(s.documents, f))
  )
    return null
  let group: { files: string[]; bytes: number; changes: number } | undefined,
    totalBytes = 0
  const groups = []
  for (const file of files) {
    const body = s.documents[file],
      original = s.project.source?.[file]
    if (body !== null && typeof body !== 'string') return null
    const size = Buffer.byteLength(body ?? '')
    totalBytes += size
    if (size > singleFileLimit || totalBytes > byteLimit(settings)) return null
    const bytes = Math.max(size, Buffer.byteLength(original ?? ''))
    if (!group || group.files.length >= settings.paths || group.bytes + bytes > settings.kib * 1024) {
      group = { files: [], bytes: 0, changes: 0 }
      groups.push(group)
    }
    group.files.push(file)
    group.bytes += bytes
    if (body !== original) group.changes++
  }
  return groups.map((g) => ({
    ...g,
    id: digest([s.planVersion, s.planHash, g.files.map((f) => [f, s.project.baseline?.[f], s.documents[f]])]),
  }))
}
export function verifyReview(s: JobState, input: { reviewedBatches: string[] }) {
  if (!s.planning?.batchReview) return
  const groups = reviewBatches(s)
  if (
    !groups?.length ||
    !Array.isArray(input.reviewedBatches) ||
    input.reviewedBatches.length !== groups.length ||
    !groups.every((g, i) => g.id === input.reviewedBatches[i])
  )
    throw Object.assign(Error('请重新核对当前候选的全部批次。'), { code: 'REVIEW_REQUIRED', status: 409 })
}
