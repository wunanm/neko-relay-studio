import path from 'node:path'
import { loadTasks, TASK_STAGES, validateStoredTasks } from './legacy/tasks.mjs'
import { DEFAULT_DATA_FILE, httpError, REASONING_EFFORTS } from './store.mjs'

export { validateStoredTasks }
export type ArchiveTask = import('./performance.mjs').HistoryTask & {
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
  function list() {
    return structuredClone(tasks).sort((left, right) =>
      String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''))
    )
  }

  function get(id: string) {
    const task = tasks.find((item) => item.id === id)

    if (!task) {
      throw httpError(404, '任务不存在。')
    }

    return structuredClone(task)
  }

  return Object.freeze({
    dataFile: absoluteDataFile,
    stageCounts: () =>
      Object.fromEntries(
        TASK_STAGES.map((stage) => [stage, tasks.filter((task) => task.stage === stage).length])
      ),
    list,
    get,
  })
}
