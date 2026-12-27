import type { JobRecord, JobState, SqlStore } from '../contracts.mjs'
import { storedText } from '../required.mts'

type Control =
  | 'status'
  | 'mode'
  | 'workflow'
  | 'planVersion'
  | 'planHash'
  | 'subjectHash'
  | 'blockedReason'
  | 'failureReason'
  | 'assignments'
  | 'nodeStates'
  | 'policy'
  | 'plan'
  | 'integrationBudget'
export type HeaderInput = Pick<JobRecord, 'id'> &
  Partial<
    Pick<
      JobRecord,
      | 'updatedAt'
      | 'createdAt'
      | 'channelSeats'
      | 'channelId'
      | 'executionThread'
      | 'title'
      | 'workspacePath'
      | 'stage'
    >
  > & {
    orchestration: Partial<Pick<JobState, Control>> & { project?: unknown; planning?: unknown }
  }
const limit = 16 * 1024
// Keep SQL projections used by channels, recycle and flight ownership at the
// original JSON paths. Oversized plans fall back to a full read for participants.
export function taskHeader(task: HeaderInput, root?: string, length = 0) {
  const {
    id,
    title,
    workspacePath,
    stage,
    createdAt,
    updatedAt,
    channelId,
    executionThread,
    channelSeats,
    orchestration: s,
  } = task
  const {
    status,
    planVersion,
    planHash,
    subjectHash,
    mode,
    workflow,
    blockedReason,
    failureReason,
    assignments,
    nodeStates,
    policy,
    plan,
    integrationBudget,
  } = s
  const base = {
    id,
    title,
    workspacePath,
    stage,
    createdAt,
    updatedAt,
    channelId,
    executionThread,
    _storage: root ? { format: 2, root, length } : undefined,
  }
  const control = {
    status,
    planVersion,
    planHash,
    subjectHash,
    mode,
    workflow,
    blockedReason,
    failureReason,
    project: s.project ? true : undefined,
    planning: s.planning ? true : undefined,
    policy: policy ? { budgets: policy.budgets } : undefined,
    integrationBudget,
  }
  const topology = Array.isArray(plan?.nodes)
    ? {
        strategy: plan.strategy,
        nodes: plan.nodes.map(({ id, role, dependsOn }) => ({ id, role, dependsOn })),
      }
    : undefined
  const json = JSON.stringify({
    ...base,
    channelSeats,
    orchestration: { ...control, plan: topology, assignments, nodeStates },
  })
  if (Buffer.byteLength(json) < limit) return json
  const reduced = JSON.stringify({ ...base, channelSeats, partial: true, orchestration: control })
  if (Buffer.byteLength(reduced) < limit) return reduced
  const minimal = JSON.stringify({
    ...base,
    partial: true,
    orchestration: { status, planVersion, planHash, subjectHash },
  })
  if (Buffer.byteLength(minimal) < limit) return minimal
  const fallback = JSON.stringify({
    id,
    stage,
    updatedAt,
    _storage: base._storage,
    partial: true,
    orchestration: { status, planVersion },
  })
  if (Buffer.byteLength(fallback) >= limit) throw Error('任务标识超出存储限制。')
  return fallback
}

export type TaskHeader = Omit<HeaderInput, 'orchestration'> & {
  partial?: boolean
  _storage?: { format: 2; root: string; length: number }
  orchestration: Omit<HeaderInput['orchestration'], 'policy' | 'plan'> & {
    policy?: Pick<JobState['policy'], 'budgets'>
    plan?: { strategy: string; nodes: Pick<JobState['plan']['nodes'][number], 'id' | 'role' | 'dependsOn'>[] }
  }
}
export function parseHeader(id: string, body: string): TaskHeader {
  const raw = JSON.parse(body)
  const header: TaskHeader = raw._storage ? raw : JSON.parse(taskHeader(raw))
  if (header.id !== id || (header._storage && header._storage.format !== 2)) throw Error('任务控制头损坏。')
  return header
}
export function readHeader(db: SqlStore, id: string) {
  const row = db.prepare('SELECT body FROM core_tasks WHERE id=?').get(id)
  return row && parseHeader(id, storedText(row.body))
}
