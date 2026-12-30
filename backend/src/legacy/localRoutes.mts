import type { ArchiveTask } from './archiveReader.mts'

export function archivedTasks(tasks: ArchiveTask[]) {
  return tasks.map((task) => ({ ...task, legacyArchive: true as const }))
}
