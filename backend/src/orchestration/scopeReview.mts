import type { ScopeChange } from '../contracts.mjs'
type Reviewed = ScopeChange & {
  allowed: boolean
  kind?: string
  before?: string
  beforeHash?: string | null
  value?: string | null
}
export type ScopeInput = {
  digest: string
  planVersion: number
  expectedUpdatedAt: string
  choices: { callId: string; action: string; files: string[]; confirmRisk?: boolean }[]
}
import { required } from '../required.mts'
import type { JobState, JobRecord, RecordedCall } from '../contracts.mjs'
import { errorInfo } from '../errorInfo.mts'
import { reviewKind } from './reviewedChanges.mts'
import { byteLimit } from './reviewBatches.mts'
import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { validateWorkspaceFile } from '../handoffBuilder.mts'
import { terminalTarget } from './workspace/checkpoint.mts'
import { snapshot, checkCandidate, names } from './project.mts'
import { guarded } from './exploration.mts'
import { baselineManifest, baselineBytes } from './workspace/baseline.mts'
import { readSource } from './projectContext.mts'
import path from 'node:path'
import { hasConflictMarkers } from './merge.mts'
import { revise } from './replan.mts'
import { sha256 } from './workspace/manifest.mts'

function check(ok: unknown, msg = '越界变更或计划版本已变化，请重新查看。'): asserts ok {
  if (!ok) throw Object.assign(Error(msg), { status: 409, code: 'SCOPE_REVIEW' })
}
function eligible(s: JobState, change: ScopeChange) {
  const file = change.path,
    p = s.project
  try {
    if (
      change.bytes > 256 * 1024 ||
      p.live ||
      p.python ||
      p.projectTests ||
      p.pytest ||
      p.fileOps ||
      p.test?.toLowerCase() === file.toLowerCase() ||
      names([file])[0] !== file ||
      Object.keys(p.baseline).some((f) => f.toLowerCase() === file.toLowerCase())
    )
      return
    const native = s.planning?.native && !s.planning.discovery && s.plan.strategy === 'team'
    const kind = reviewKind(file)
    if (kind) return native && change.type !== 'deleted' && !change.renamePeer ? kind : undefined
    if (guarded(file, s.planning?.discovery?.excluded ?? []) || !/\.(?:[cm]?js|jsx|tsx?|css)$/i.test(file))
      return
    if (change.type === 'deleted' || change.renamePeer) return native ? 'operation' : undefined
    if (change.review === 'integration') return 'source'
  } catch {
    return
  }
}
async function text(folder: string, file: string) {
  const { absolute } = await validateWorkspaceFile(folder, file)
  check((await stat(absolute)).size <= 256 * 1024, '文件超出审阅上限，请退回成员处理。')
  const bytes = await readFile(absolute)
  check(!bytes.includes(0) && Buffer.from(bytes.toString()).equals(bytes), '不能采纳非文本文件。')
  return bytes.toString()
}
async function reviewTarget(
  home: string,
  task: JobRecord,
  call: RecordedCall,
  hash: (value: unknown) => string
) {
  const s = task.orchestration
  if (s.planning?.discovery) {
    const draft = s.scopeDrafts?.[call.id]
    check(
      draft &&
        call.tool?.name === 'propose' &&
        draft.callId === call.id &&
        draft.nodeId === call.nodeId &&
        draft.planHash === s.planHash &&
        draft.attemptId === call.attemptId &&
        hash(draft) === call.tool.proposalHash &&
        draft.baselineHash === s.planning.discovery.receipt.baselineHash
    )
    return {
      dispose: undefined,
      checkpointId: required(call.tool, 'call.tool').proposalHash,
      revision: s.planVersion,
      outsideCount: draft.changes.length,
      scopeReview: draft.changes,
      async read(file: string) {
        check(Object.hasOwn(draft.files, file) && typeof draft.files[file] === 'string')
        return draft.files[file]
      },
    }
  }
  const target = await terminalTarget(home, task, call.id)
  return {
    ...call.native,
    scopeReview: required(call.native?.scopeReview, 'scopeReview'),
    read: (file: string) => text(target.cwd, file),
    dispose: () => ('dispose' in target ? target.dispose() : undefined),
  }
}

export async function scopePreview(home: string, task: JobRecord, hash: (value: unknown) => string) {
  const s = task.orchestration
  check(
    s.status === 'blocked' &&
      s.blockedReason === 'SCOPE_REVIEW' &&
      (s.planning?.native || s.planning?.discovery) &&
      !s.invocations.some((c) => ['running', 'pending', 'cancel_requested', 'unknown'].includes(c.status))
  )
  const rows = []
  const pool = path.join(home, 'base')
  const b0 = await baselineManifest(pool, s.planning.discovery?.receipt ?? s.project.nativeBase)
  let bytes = 0
  for (const node of s.plan.nodes.filter((n) => s.nodeStates[n.id]?.status === 'failed')) {
    const call = s.invocations.find((c) => c.attemptId === s.nodeStates[node.id].currentAttemptId)
    if (
      !call ||
      !(call.native?.scopeReview || s.scopeDrafts?.[call.id]) ||
      call.reason !== 'WRITE_OUT_OF_SCOPE'
    )
      continue
    const target = await reviewTarget(home, task, call, hash)
    const { checkpointId, revision, outsideCount, scopeReview } = target
    const row = {
      nodeId: node.id,
      agentId: required(call, 'call').agentId,
      callId: required(call, 'call').id,
      attemptId: required(call, 'call').attemptId,
      checkpointId,
      revision,
      outsideCount,
      changes: scopeReview.map((change): Reviewed => ({ ...change, allowed: false })),
    }
    try {
      async function processChange(change: Reviewed) {
        const kind = eligible(s, change)
        const initial = Object.hasOwn(b0.files, change.path) ? b0.files[change.path] : null
        const limit = Math.max(change.bytes, initial?.size ?? 0)
        if (!kind || limit > 256 * 1024 || bytes + limit > byteLimit(s.planning?.batchReview)) return
        const removed = change.type === 'deleted'
        function matchesRemovedInitialChange() {
          return (removed && !initial) || (change.type === 'added' && initial)
        }
        if (matchesRemovedInitialChange()) return
        const value = removed ? null : await target.read(change.path)
        if (value !== null) check(sha256(value) === change.hash)
        const policy = { manualReview: true, manualLock: kind === 'dependency' }
        try {
          if (value !== null) {
            const after = await readSource(
              '',
              change.path,
              {},
              { ...policy, bytes: async () => Buffer.from(value) }
            )
            check(after.hash === change.hash)
          }
          if (initial) {
            const original = await readSource(
              '',
              change.path,
              {},
              { ...policy, bytes: (file: string) => baselineBytes(pool, b0, file) }
            )
            if (original.hash === change.hash) return
            change.before = original.body
          }
        } catch (error) {
          if (errorInfo(error).code === 'INVALID_PROJECT_CONTEXT') return
          throw error
        }
        bytes += limit
        change.beforeHash = initial?.sha256 ?? null
        change.kind = kind
        change.allowed = true
        change.value = value
      }
      for (const change of row.changes) {
        await processChange(change)
      }
      for (const c of row.changes)
        if (
          c.renamePeer &&
          !row.changes.some(
            (peer: { allowed: unknown; path: string }) => peer.allowed && peer.path === c.renamePeer
          )
        )
          c.allowed = false
    } finally {
      await target.dispose?.()
    }
    rows.push(row)
  }
  check(rows.length)
  return { rows, digest: hash([task.id, task.updatedAt, s.planHash, s.planVersion, rows]) }
}
export async function resolveScope(
  home: string | undefined,
  task: JobRecord,
  input: ScopeInput,
  hash: (value: unknown) => string,
  options: { includeOutputs?: string[]; protectedPaths: string[] },
  now: string
) {
  check(home)
  const view = await scopePreview(home, task, hash)
  const s = structuredClone(task.orchestration),
    p = s.project
  const plan = structuredClone(s.plan)
  const choices = input.choices
  check(
    input.digest === view.digest &&
      input.planVersion === s.planVersion &&
      input.expectedUpdatedAt === task.updatedAt &&
      Array.isArray(choices) &&
      choices.length === view.rows.length
  )
  const additions: string[] = [],
    records = [],
    operations: JobState['project']['fileOps'] = [],
    extras: NonNullable<JobState['project']['reviewedExtras']> = [],
    pinned = new Map()
  for (const row of view.rows) {
    const choice = choices.find((c: { callId: string }) => c?.callId === row.callId)
    check(choice && ['accept', 'discard', 'return'].includes(choice.action) && Array.isArray(choice.files))
    const { action, files } = choice
    check(action === 'accept' ? files.length > 0 : files.length === 0)
    const node = required(
      plan.nodes.find((n) => n.id === row.nodeId),
      'node'
    )
    const initialRecord = {
        kind: 'scope',
        nodeId: row.nodeId,
        callId: row.callId,
        checkpointId: row.checkpointId,
        revision: row.revision,
        previousScope: [...node.writeScope],
        action,
        files,
        at: now,
      },
      record: typeof initialRecord & { adoptedAttemptId?: string } = initialRecord
    records.push(record)
    if (action === 'return') continue
    if (p.fileOps) check(action === 'discard', '已有文件操作时，请退回后按原范围重新提交。')
    const result = Object.create(null)
    const target = await reviewTarget(
      home,
      task,
      required(
        task.orchestration.invocations.find((c) => c.id === row.callId),
        'scope call'
      ),
      hash
    )
    try {
      for (const file of node.writeScope) {
        const op = p.fileOps?.find((o) => o.from === file && o.owner === node.id)
        if (op) {
          await target.read(file).then(
            () => check(false, '成员尚未按计划移除文件，请退回。'),
            (err: { code: string }) => {
              if (err.code !== 'ENOENT') throw err
            }
          )
          result[file] = null
        } else result[file] = await target.read(file)
      }
      async function processFile(file: string) {
        const change = row.changes.find(
          (c: { allowed: unknown; path: string }) => c.allowed && c.path === file
        )
        check(
          change && !additions.some((f) => f.toLowerCase() === file.toLowerCase()),
          '禁止采纳受保护或其他成员负责的路径。'
        )
        check(!change.renamePeer || files.includes(change.renamePeer), '重命名需要同时核对新旧两个路径。')
        if (change.kind !== 'source') check(choice?.confirmRisk === true, '请在桌面明确确认高风险变更。')
        pinned.set(file, change.beforeHash)
        additions.push(file)
        if (change.type === 'deleted') {
          operations.push({
            kind: change.renamePeer ? 'rename' : 'delete',
            from: file,
            ...(change.renamePeer && { to: change.renamePeer }),
            owner: node.id,
          })
          result[file] = null
        } else {
          const value = await target.read(file)
          check(sha256(value) === change.hash)
          check(change.kind && change.hash && change.beforeHash !== undefined)
          if (!['operation', 'source'].includes(change.kind)) {
            check(!hasConflictMarkers(value), '补充文件包含未解决冲突。')
            extras.push({
              path: file,
              kind: change.kind,
              nodeId: node.id,
              callId: row.callId,
              beforeHash: change.beforeHash,
              hash: change.hash,
              value,
            })
            return
          }
          result[file] = value
        }
        node.writeScope.push(file)
      }
      for (const file of files) {
        await processFile(file)
      }
    } finally {
      await target.dispose?.()
    }
    const values = Object.values<string | null>(result).filter((v) => v !== null)
    check(
      values.every((v) => !hasConflictMarkers(v)) &&
        values.reduce((a, b) => a + Buffer.byteLength(b), 0) <= byteLimit(s.planning?.batchReview),
      '仍有冲突标记或文件过大，请退回处理。'
    )
    const checked = await checkCandidate(node, { status: 'succeeded', summary: '桌面检查点裁决' }, result)
    check(checked.status === 'succeeded', '分工文件未通过静态检查，请退回成员。')
    const id = randomUUID(),
      output = { files: required(checked.files, 'checked files') }
    s.outputs ??= {}
    s.outputs[node.id] = output
    s.attempts.push({
      id,
      nodeId: node.id,
      agentId: row.agentId,
      kind: 'scope_review',
      sourceAttemptId: row.attemptId,
      status: 'succeeded',
      startedAt: now,
      endedAt: now,
      checks: checked.checks,
      files: output.files,
      resultHash: hash(output),
    })
    s.nodeStates[node.id] = { status: 'succeeded', currentAttemptId: id, updatedAt: now }
    record.adoptedAttemptId = id
  }
  if (operations.length) {
    check(operations.length <= 32, '单次最多确认 32 项文件操作，请拆分任务。')
    p.fileOps = operations
  }
  if (extras.length) {
    const files = Object.fromEntries(extras.map((c) => [c.path, c.value]))
    const checked = await checkCandidate({ writeScope: Object.keys(files) }, { status: 'succeeded' }, files)
    check(checked.status === 'succeeded', '补充文件未通过静态检查，请退回处理。')
    p.reviewedExtras = [...(p.reviewedExtras ?? []), ...extras]
  }
  p.files = names([...p.files, ...additions], s.planning?.batchReview)
  const sources = await snapshot({ ...task, orchestration: s }, options)
  for (const [file, digest] of Object.entries(p.baseline))
    check(sources.baseline[file] === digest, '源文件已改变，请重新核对基线。')
  for (const [file, digest] of pinned)
    check(sources.baseline[file] === digest, '补充或移除的文件已改变，请重新审阅。')
  delete s.scopeDrafts
  const recheck = new Set()
  for (const [index, n] of plan.nodes.entries()) {
    const authors = records.filter(
      (r) => r.files.length && plan.nodes.slice(0, index).some((a) => a.id === r.nodeId)
    )
    if (n.duty === 'integrator' && authors.length) {
      n.dependsOn = [...new Set([...n.dependsOn, ...authors.map((r) => r.nodeId)])]
      n.goal += '。核对经用户采纳的跨模块改动及调用方影响，保持原验收条件。'
      recheck.add(n.id)
    }
    if (n.role === 'reviewer' || n.dependsOn.some((id) => recheck.has(id))) recheck.add(n.id)
  }
  const kept = plan.nodes
    .filter((n) => s.nodeStates[n.id].status === 'succeeded' && !recheck.has(n.id))
    .map((n) => n.id)
  const rerun = plan.nodes.filter((n) => !kept.includes(n.id)).map((n) => n.id)
  s.decisions.push(...records)
  const hint = {
    reason: 'SCOPE_REVIEW',
    kept,
    rerun,
    changed: additions,
    scopeDecisions: records,
    previousMaxCalls: s.policy.budgets.maxCalls,
    maxCalls: s.policy.budgets.maxCalls,
  }
  return revise(s, { hint, sources, plan }, hash, now)
}
