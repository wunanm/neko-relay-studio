import { stat } from 'node:fs/promises'
import path from 'node:path'
import { httpError } from './storage.mts'

type Archive = Awaited<ReturnType<typeof import('./legacy/archiveReader.mts').readTaskArchive>>

async function openArchive(file: string): Promise<Archive> {
  try {
    if (!(await stat(file)).isFile()) throw httpError(500, '历史任务路径不是文件。')
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    // Match the existing dashboard shape without importing the legacy parser.
    const stages = [
      'CREATED',
      'NEKO_WORKING',
      'WAITING_HANDOFF_APPROVAL',
      'GPT_WORKING',
      'SELECT_LANE',
      'FAILED',
      'IN_REVIEW',
      'APPROVED',
    ]
    return Object.freeze({
      dataFile: file,
      stageCounts: () => Object.fromEntries(stages.map((stage) => [stage, 0])),
      list: () => [],
      get: () => {
        throw httpError(404, '任务不存在。')
      },
    })
  }
  return (await import('./legacy/archiveReader.mts')).readTaskArchive(file)
}

export function lazyArchive(dataFile: string) {
  let pending: Promise<Archive> | undefined
  const file = path.resolve(dataFile)
  const load = () => (pending ??= openArchive(file))
  return {
    dataFile: file,
    load,
    get: async (id: string) => (await load()).get(id),
    list: async () => (await load()).list(),
    stageCounts: async () => (await load()).stageCounts(),
  }
}
