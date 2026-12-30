import { httpError } from '../storage.mts'
import type { ArchiveTask } from './archiveReader.mts'
export function immutableStore(absoluteDataFile: string, tasks: ArchiveTask[], stages: readonly string[]) {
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
      Object.fromEntries(stages.map((stage) => [stage, tasks.filter((task) => task.stage === stage).length])),
    list,
    get,
  })
}
