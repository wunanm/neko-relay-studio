import type { JobRecord, JobState, RecordedCall, StepSpec } from '../contracts.mjs'

// Test only. Legacy snapshots and unit tests deliberately omit unrelated fields.
// Keep the supplied values and their exact enumerable keys, including omissions.
// Validate the identity, state and container fields a sparse fixture may provide.
type SparseState = {
  status?: string
  mode?: string
  planVersion?: number
  plan?: object
  project?: object
  invocations?: object[]
  assignments?: object
  nodeStates?: object
  [field: string]: unknown
}
type SparseTask = {
  id?: string
  title?: string
  command?: string
  workspacePath?: string
  orchestration?: SparseState | JobState
  [field: string]: unknown
}
export function stateFixture<T extends SparseState | JobState>(state: T | undefined) {
  if (!state) throw Error('缺少测试状态')
  return state as T & JobState
}
export function taskFixture<T extends SparseTask | JobRecord>(task: T | undefined) {
  if (!task) throw Error('缺少测试任务')
  return task as T & JobRecord
}
export function stepFixture<
  T extends
    | StepSpec
    | { id?: string; duty?: string; writeScope?: string[]; dependsOn?: string[]; [field: string]: unknown },
>(step: T) {
  return step as T & StepSpec
}
export function callFixture<
  T extends { id: string; status?: string; agentId?: string; nodeId?: string; [field: string]: unknown },
>(call: T) {
  return call as T & RecordedCall
}
