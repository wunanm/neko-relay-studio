import assert from 'node:assert/strict'
export function createdId(task: unknown) {
  assert(task && typeof task === 'object' && 'id' in task && typeof task.id === 'string')
  return task.id
}
export function verifiedTask(value: unknown) {
  assert(value && typeof value === 'object' && 'updatedAt' in value && typeof value.updatedAt === 'string')
  assert('orchestration' in value)
  const state = value.orchestration
  assert(state && typeof state === 'object' && 'status' in state && typeof state.status === 'string')
  return {
    updatedAt: value.updatedAt,
    orchestration: {
      status: state.status,
      blockedReason:
        'blockedReason' in state && typeof state.blockedReason === 'string' ? state.blockedReason : undefined,
      failureReason:
        'failureReason' in state && typeof state.failureReason === 'string' ? state.failureReason : undefined,
      planHash: 'planHash' in state && typeof state.planHash === 'string' ? state.planHash : undefined,
    },
  }
}
