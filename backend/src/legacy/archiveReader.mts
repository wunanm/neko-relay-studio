import path from 'node:path'
import { DEFAULT_DATA_FILE, REASONING_EFFORTS } from '../storage.mts'
import { immutableStore } from './store.mts'
import { loadTasks, TASK_STAGES, validateStoredTasks } from './tasks.mts'

export { validateStoredTasks }
export type ArchiveTask = import('../performance.mts').HistoryTask & {
  id: string
  workspacePath: string
  stage: string
  updatedAt?: string
  proxyPort?: number
  reviewNote?: string
  lanes?: { id: string; workspacePath?: string }[]
  artifacts?: { path?: string; author?: string }[]
}

// Captures a single immutable-on-disk archive at startup. Configuration stores
// may share its directory, never its contents or mutation lifecycle.
export async function readTaskArchive(dataFile = DEFAULT_DATA_FILE) {
  const absoluteDataFile = path.resolve(dataFile)
  const tasks = (await loadTasks(absoluteDataFile, REASONING_EFFORTS)) as ArchiveTask[]
  return immutableStore(absoluteDataFile, tasks, TASK_STAGES)
}
