import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { executionTier } from '../../../packages/protocol/index.mts'
import type { JobRecord } from '../contracts.mjs'
import { normalizeRelativePath, validateWorkspaceFile } from '../handoffBuilder.mts'
import { readRegularFileBounded } from '../security/safeFs.mts'
import { allowedConversationWrites, canAutoRead } from './executionScope.mts'
import { workspaceIdentity } from './incremental.mts'
import { byteLimit, pathLimit, singleFileLimit } from './reviewBatches.mts'
import { newUnitTarget } from './scopeHints.mts'
import { companionDigests } from './targetedChecks.mts'

export function problem(code: string, message: string, status = 400) {
  return Object.assign(new Error(message), { status, code })
}

export function names(
  paths: string[] | undefined,
  batches: Parameters<typeof pathLimit>[0] = false,
  ci = false
) {
  if (!Array.isArray(paths) || paths.length > pathLimit(batches))
    throw problem('INVALID_SCOPE', `每组最多选择 ${pathLimit(batches)} 个文件`)
  return paths.map((value) => {
    const file = normalizeRelativePath(value)
    if (
      (ci && file.startsWith('.github/') && executionTier(file) === 2 ? file.slice(8) : file)
        .split('/')
        .some((p) =>
          /^(?:\.|node_modules$|__proto__$|credentials\b|secrets?\b|id_rsa\b|id_ed25519\b)/i.test(p)
        ) ||
      /\.(?:key|p12|pem|pfx|sqlite|db|exe|dll)$/i.test(file)
    ) {
      throw problem('INVALID_SCOPE', '请选择普通项目源文件')
    }
    return file
  })
}

export const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

function submissionScope(task: JobRecord, submitted: boolean) {
  const state = task.orchestration
  const { files, test, suite } = state.project
  const autoRead = submitted && canAutoRead(state, files)
  const createOnly =
    submitted &&
    state.decisionTier === 'L0' &&
    files.length === 1 &&
    newUnitTarget(task) === files[0] &&
    !state.planning.files.length &&
    !test &&
    !suite
      ? files[0]
      : undefined
  if (submitted && state.planning?.draftUnit && !createOnly)
    throw problem('REVIEW_PLAN', '请先确认测试文件范围。', 409)
  if (
    submitted &&
    state.planning?.conversationExecution &&
    ((!state.planning.files.length && !autoRead && !createOnly) ||
      files.some((file) => executionTier(file) !== 1))
  )
    throw problem('REVIEW_PLAN', '请核对本轮修改范围和受控配置。', 409)
  return { autoRead, createOnly }
}

export async function snapshot(
  task: JobRecord,
  options: { includeOutputs?: string[]; protectedPaths: string[] },
  submitted = false
) {
  const identity = await workspaceIdentity(task.workspacePath)
  const { files, references, test, suite } = task.orchestration.project
  const state = task.orchestration
  if (
    state.planning?.restrictReads &&
    (!state.planning.files.length ||
      references.length ||
      test ||
      state.planning.native ||
      state.planning.runCompanion)
  )
    throw problem('READ_ONLY_INTENT', '不能扩大限读任务的文件范围。', 403)
  if (!allowedConversationWrites(state.planning, files))
    throw problem('WRITE_OUT_OF_SCOPE', '计划包含只读、禁改或受保护文件。', 403)
  if (state.planning?.reviewRoot && state.planning.reviewRoot !== identity)
    throw problem('WORKSPACE_CHANGED', '项目目录已变化，请重新确认本机检查。', 409)
  const { autoRead, createOnly } = submissionScope(task, submitted)
  const max = byteLimit(task.orchestration.planning?.batchReview)
  const baseline: Record<string, string | null> = {},
    source: Record<string, string> = {}
  let bytes = 0
  for (const rel of [...files, ...references, ...(test && !suite ? [test] : [])]) {
    const { absolute } = await validateWorkspaceFile(task.workspacePath, rel, options)
    const info = await lstat(absolute).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (info && rel === createOnly) throw problem('REVIEW_PLAN', '该单测文件已经存在，请先确认范围。', 409)
    const plan = task.orchestration.planning
    // A planner may invent a new path, but cannot silently disclose an
    // existing file outside the user's selected input and output scope.
    if (
      submitted &&
      info &&
      plan &&
      !plan.discovery &&
      !(autoRead && files.includes(rel)) &&
      !plan.files.includes(rel) &&
      !plan.references.includes(rel) &&
      rel !== plan.test &&
      !task.orchestration.context?.refs.some(
        (ref) => ref.full && ref.file === rel && references.includes(rel)
      )
    )
      throw problem('REVIEW_PLAN', '计划涉及尚未授权的已有文件，请先确认范围。', 409)
    if (autoRead && files.includes(rel) && !info)
      throw problem('REVIEW_PLAN', '候选文件已变化，请重新确认。', 409)
    if (info && (info.size > singleFileLimit || bytes + info.size > max))
      throw problem('INVALID_SOURCE', `指定文件单个上限 256 KiB，总计上限 ${max / 1024} KiB`)
    if (!info) {
      if (!files.includes(rel)) throw problem('MISSING_INPUT', `找不到只读文件 ${rel}`)
      baseline[rel] = null
      continue
    }
    const data = await readRegularFileBounded(
      task.workspacePath,
      rel,
      options,
      Math.min(singleFileLimit, max - bytes)
    )
    baseline[rel] = sha(data)
    bytes += data.length
    if (
      bytes > max ||
      data.length > singleFileLimit ||
      data.includes(0) ||
      !Buffer.from(data.toString()).equals(data)
    ) {
      throw problem('INVALID_SOURCE', `请选择总计不超过 ${max / 1024} KiB 的 UTF-8 文本`)
    }
    source[rel] = data.toString()
  }
  if (identity !== (await workspaceIdentity(task.workspacePath)))
    throw problem('WORKSPACE_CHANGED', '读取期间项目目录已更换。', 409)
  const companions = await companionDigests(
    { ...task, orchestration: { ...state, project: { ...state.project, source, baseline } } },
    options
  )
  return { baseline, source, workspaceIdentity: identity, ...(companions && { companions }) }
}
