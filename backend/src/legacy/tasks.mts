import { readFile } from 'node:fs/promises'
function missingArchive(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}
function parseErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export const TASK_STAGES = Object.freeze([
  'CREATED',
  'NEKO_WORKING',
  'WAITING_HANDOFF_APPROVAL',
  'GPT_WORKING',
  'SELECT_LANE',
  'FAILED',
  'IN_REVIEW',
  'APPROVED',
])

export const WORKFLOW_TOPOLOGIES = Object.freeze(['relay', 'fanout', 'hybrid'])
type LegacyTask = {
  id: string
  stage: string
  workspacePath: string
  timeline: unknown[]
  artifacts: unknown[]
  reviewChecklist: unknown[]
  topology: string
  nekoModel?: string
  gptModel?: string
  gptReasoningEffort: string
  lanes: unknown[]
  winningLaneId?: string | null
}
export function validateStoredTasks(tasks: unknown): asserts tasks is LegacyTask[] {
  if (!Array.isArray(tasks)) {
    throw new Error('tasks.json 必须是任务数组或包含 tasks 数组的对象。')
  }

  const ids = new Set()

  for (const task of tasks) {
    if (
      !task ||
      typeof task !== 'object' ||
      typeof task.id !== 'string' ||
      !task.id ||
      typeof task.workspacePath !== 'string' ||
      !TASK_STAGES.includes(task.stage) ||
      !Array.isArray(task.timeline) ||
      !Array.isArray(task.artifacts) ||
      !Array.isArray(task.reviewChecklist)
    ) {
      throw new Error('tasks.json 包含无效任务，原始文件已保留。')
    }

    if (ids.has(task.id)) {
      throw new Error(`tasks.json 包含重复任务 ID：${task.id}`)
    }

    ids.add(task.id)
  }
}

export async function loadTasks(absoluteDataFile: string, efforts: readonly string[]) {
  let tasks: unknown[] = []
  let source = ''

  try {
    source = await readFile(absoluteDataFile, 'utf8')
  } catch (error) {
    if (!missingArchive(error)) {
      throw error
    }
  }

  source = source.replace(/^\uFEFF/, '').trim()

  if (source) {
    let parsed: { tasks: unknown[] }

    try {
      parsed = JSON.parse(source)
    } catch (error) {
      throw new Error(`无法解析 ${absoluteDataFile}，原始文件已保留。${parseErrorMessage(error)}`)
    }

    tasks = Array.isArray(parsed) ? parsed : parsed?.tasks
    validateStoredTasks(tasks)
    for (const item of tasks) {
      if (!WORKFLOW_TOPOLOGIES.includes(item.topology)) item.topology = 'relay'
      // Only records predating model selection lack this field. Preserve a
      // retired or unknown identity for the archive display.
      if (item.nekoModel == null) item.nekoModel = 'carbon'
      else if (typeof item.nekoModel !== 'string' || !item.nekoModel.trim()) item.nekoModel = 'unknown'
      if (typeof item.gptModel !== 'string' || !item.gptModel.trim()) {
        item.gptModel = 'gpt-6.3-astra'
      }
      if (!efforts.includes(item.gptReasoningEffort)) {
        item.gptReasoningEffort = 'high'
      }
      if (!Array.isArray(item.lanes)) item.lanes = []
      if (item.winningLaneId === undefined) item.winningLaneId = null
    }
  }

  return tasks
}
