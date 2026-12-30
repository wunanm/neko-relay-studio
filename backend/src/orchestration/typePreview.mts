import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { JobRecord, JobState } from '../contracts.mjs'
import { normalizeRelativePath } from '../handoffBuilder.mts'
import { hasProjectDiff } from './candidateFailure.mts'
import { allowedConversationWrites } from './executionScope.mts'
import { nativeBuildAccess } from './exploration.mts'
import { workspaceIdentity } from './incremental.mts'
import { planDigest } from './planner.mts'
import { withScratch } from './projectChecks.mts'
import { previewGraph } from './projectGraph.mts'
import { checkTypes, type TargetCheck } from './targetedChecks.mts'
import { sha256 } from './workspace/manifest.mts'

type Hash = (value: unknown) => string
type Request = Record<string, unknown> | undefined
function conflict(): never {
  throw Object.assign(Error('草稿、项目或计划已变化，请刷新后重新核对。'), {
    status: 409,
    code: 'ORCHESTRATION_CONFLICT',
  })
}
function partialTypes(s: JobState) {
  return s.evidence.some(
    (e) =>
      e.validity === 'valid' &&
      e.gateId === 'targeted' &&
      e.status === 'passed' &&
      e.source === 'engine' &&
      e.planVersion === s.planVersion &&
      e.subject.scope === 'integrated_tree' &&
      e.subject.treeHash === s.subjectHash &&
      e.checks?.some((row) => {
        const c = row as Partial<TargetCheck>
        return (
          c.kind === 'type' &&
          c.status === 'partial' &&
          !!c.file &&
          /\.[cm]?tsx?$/i.test(c.file) &&
          s.project.files.includes(c.file) &&
          typeof s.documents[c.file] === 'string' &&
          sha256(s.documents[c.file]) === c.contentHash
        )
      })
  )
}

function binding(task: JobRecord, body: Request, hash: Hash) {
  const s = task.orchestration,
    p = s.project
  if (
    body?.reviewedProjectTypes !== true ||
    Object.keys(body).some(
      (k) =>
        !['expectedUpdatedAt', 'planHash', 'planVersion', 'subjectHash', 'reviewedProjectTypes'].includes(k)
    )
  )
    throw Object.assign(Error('请在桌面确认本次草稿的静态类型检查。'), {
      status: 403,
      code: 'PROJECT_TYPES_APPROVAL',
    })
  if (
    s.status !== 'awaiting_merge_approval' ||
    !s.planning?.conversationExecution ||
    !s.planning.native ||
    !p?.nativeBase?.baselineHash ||
    !p.workspaceIdentity ||
    !s.documents ||
    !s.subjectHash ||
    !s.planHash ||
    task.updatedAt !== body.expectedUpdatedAt ||
    s.planVersion !== body.planVersion ||
    s.planHash !== body.planHash ||
    s.subjectHash !== body.subjectHash ||
    hash(s.documents) !== s.subjectHash ||
    planDigest(s, hash) !== s.planHash
  )
    conflict()
  if (
    s.invocations.some((c) => ['running', 'pending', 'unknown', 'cancel_requested'].includes(c.status)) ||
    !s.approvals.some(
      (a) =>
        a.gate === 'plan' &&
        a.status === 'approved' &&
        a.planVersion === s.planVersion &&
        a.planHash === s.planHash
    ) ||
    !allowedConversationWrites(s.planning, p.files) ||
    !hasProjectDiff(p, s.documents) ||
    !partialTypes(s) ||
    !p.files.every((file) => Object.hasOwn(s.documents, file) && typeof s.documents[file] === 'string') ||
    Object.keys(s.documents).some((file) => !p.files.includes(file))
  )
    conflict()
  return {
    id: task.id,
    expectedUpdatedAt: task.updatedAt,
    planVersion: s.planVersion,
    planHash: s.planHash,
    subjectHash: s.subjectHash,
    workspaceIdentity: p.workspaceIdentity,
    baselineHash: p.nativeBase.baselineHash,
  }
}

async function inspect(task: JobRecord, bound: ReturnType<typeof binding>, nativeHome: string) {
  const s = task.orchestration
  const signal = AbortSignal.timeout(120000)
  const local = nativeBuildAccess(nativeHome, s, signal)
  let files: string[] = [],
    result: TargetCheck
  try {
    const preview = await previewGraph(s, { ...bound, reviewedProjectTypes: true }, local, signal)
    files = preview.files
    result = await withScratch(async (dir) => {
      for (const file of files) {
        const name = path.join(dir, normalizeRelativePath(file))
        await mkdir(path.dirname(name), { recursive: true })
        await writeFile(name, s.documents[file], { flag: 'wx', signal })
      }
      return checkTypes(dir, files, task, s.documents, withScratch, signal, local, preview.graph)
    })
    signal.throwIfAborted()
  } catch {
    result = {
      file: '',
      kind: 'type',
      passed: false,
      status: 'unavailable',
      detail: signal.aborted
        ? '本机补查超时，未完成类型检查，请稍后重试。'
        : '冻结快照无法读取或静态检查中断，请重新核对。',
    }
  }
  return {
    ...bound,
    checkedAt: new Date().toISOString(),
    status: result.status ?? (result.passed ? 'passed' : 'failed'),
    detail: result.detail ?? '未能完成静态类型检查。',
    files,
  }
}

// Share only the work in progress. Each desktop request must independently
// authorize the snapshot and check it again before receiving the result.
const pending = new Map<string, ReturnType<typeof inspect>>()
export async function typePreview(
  task: JobRecord,
  body: Request,
  nativeHome: string,
  current: () => JobRecord,
  hash: Hash
) {
  const bound = binding(task, body, hash)
  if ((await workspaceIdentity(task.workspacePath)) !== bound.workspaceIdentity) conflict()
  const key = JSON.stringify([nativeHome, task.workspacePath, bound])
  let work = pending.get(key)
  if (!work) {
    work = inspect(task, bound, nativeHome).finally(() => pending.delete(key))
    pending.set(key, work)
  }
  const result = await work
  if (
    (await workspaceIdentity(task.workspacePath)) !== bound.workspaceIdentity ||
    hash(binding(current(), body, hash)) !== hash(bound)
  )
    conflict()
  return { ...result, files: [...result.files] }
}
