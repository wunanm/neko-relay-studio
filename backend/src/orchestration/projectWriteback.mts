import type { JobRecord } from '../contracts.mjs'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { commitBatch, fingerprint } from '../workspaceFiles.mts'
import { allowedConversationWrites } from './executionScope.mts'
import { previewWriteback, projectedState, verifiedReceipt } from './incremental.mts'
import { problem, sha } from './projectSnapshot.mts'
import { verifyReview } from './reviewBatches.mts'
import { journalWrite } from './writeback.mts'

export async function changedFiles(
  task: Pick<JobRecord, 'workspacePath' | 'orchestration'>,
  options: { protectedPaths?: string[]; includeOutputs?: string[] },
  selected?: Set<string>
) {
  const changed = []
  for (const [rel, old] of Object.entries(task.orchestration.project.baseline)) {
    if (selected && !selected.has(rel)) continue
    const { absolute } = await validateWorkspaceFile(task.workspacePath, rel, options)
    if ((await fingerprint(absolute)) !== old) changed.push(rel)
  }
  return changed
}

export async function checkBaseline(
  task: Pick<JobRecord, 'workspacePath' | 'orchestration'>,
  options: { protectedPaths?: string[]; includeOutputs?: string[] }
) {
  const changed = await changedFiles(task, options)
  if (changed.length) throw problem('WORKSPACE_CHANGED', `文件已改变，请重新核对 ${changed.join('、')}`, 409)
}

export async function applyProject(
  task: JobRecord,
  options: { includeOutputs?: string[]; protectedPaths: string[] },
  transaction: NonNullable<Parameters<typeof commitBatch>[2]>,
  journal?: Parameters<typeof journalWrite>[4]
) {
  const submitted = journal?.input.reviewedWriteback
  if (submitted !== undefined && journal?.actor !== 'desktop')
    throw problem('PROJECT_CONSENT', '外部修改需要在桌面端核对。', 403)
  const { targets, review, revisions, pending } = await previewWriteback(task, options, submitted?.choices)
  if (
    !allowedConversationWrites(
      task.orchestration.planning,
      targets.map((t) => t.file)
    )
  )
    throw problem('WRITE_OUT_OF_SCOPE', '禁止写入只读或受保护文件。', 403)
  if (pending || (revisions ? !verifiedReceipt(task, revisions, submitted) : submitted !== undefined))
    throw problem(
      journal ? 'WRITEBACK_REVIEW_REQUIRED' : 'WORKSPACE_CHANGED',
      '检测到外部修改，请在桌面端核对最终差异后再写回。',
      409
    )
  if (journal && !journal.retry && task.orchestration.planning?.batchReview)
    verifyReview(revisions ? projectedState(task.orchestration, revisions) : task.orchestration, {
      reviewedBatches: journal.input.reviewedBatches ?? [],
    })
  const edits = []
  for (const { file, base, right } of targets) {
    const revision = revisions?.find((r) => r.file === file)
    const before = revision ? revision.before : base
    const content = revision ? revision.after : right
    if (content === before) continue
    const old = before === null ? null : sha(before)
    if (content === null) edits.push({ path: file, old, hash: null })
    else edits.push({ path: file, old, content, hash: sha(content) })
  }
  // Install destinations before removing sources. commitBatch keeps byte-for-byte
  // backups until the task and approval transaction is durable.
  edits.sort((a, b) => Number(a.hash === null) - Number(b.hash === null))
  if (journal && edits.length)
    await journalWrite(task, edits, options, transaction, { ...journal, revisions })
  else if (edits.length) await commitBatch(task.workspacePath, edits, transaction)
  if (revisions && review) return { revisions, review }
}
