import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { JobRecord } from './contracts.mjs'
import { projectMemory } from './projectMemory.mts'
import { sensitive } from './retro.mts'
import { DEFAULT_DATA_FILE, httpError } from './storage.mts'

function key(p: string) {
  const absolute = path.resolve(p)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}
type ProjectHistory = { workspacePath: string; stage?: string; team?: unknown; reviewNote?: string }[]
export function projects(store: { dataFile: string; list: () => ProjectHistory | Promise<ProjectHistory> }) {
  const file =
    key(store.dataFile) === key(DEFAULT_DATA_FILE)
      ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'NekoRelayStudio', 'projects.json')
      : `${store.dataFile}.projects.json`
  let queue = Promise.resolve()
  let memoryChanged: (root: string, notes: { id: string; text: string }[]) => void
  const records = projectMemory(store.dataFile, file)
  const related = async (root: string) =>
    (await store.list()).filter((t: { workspacePath: string }) => key(t.workspacePath) === key(root))
  async function lessons(root: string) {
    const saved = records.load(key(root))?.notes || []
    const recent = (await related(root))
      .filter((t) => t.stage === 'APPROVED' && t.team && t.reviewNote?.trim() && !sensitive(t.reviewNote))
      .slice(0, 3)
      .map((t) => t.reviewNote?.slice(0, 400))
    return [...new Set([...saved.slice(0, 8).map((n: { text: string }) => n.text), ...recent])]
  }
  async function manage(
    task: { workspacePath: string; title: string; id?: string },
    body: { action: string; version?: number; text?: string; id?: string }
  ) {
    const root = key(task.workspacePath)
    const project = records.load(root) ?? { root, notes: [], hidden: [], version: 0 }
    const { action } = body
    if (action !== 'list') {
      if (body.version !== project.version) throw httpError(409, '项目记录已变化，请刷新后重试')
      function handleSave() {
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        if (!text || text.length > 400 || sensitive(text))
          throw httpError(400, '请输入 1–400 字，请勿保存凭据')
        if (project.notes.some((n: { id: string; text: string }) => n.id !== body.id && n.text === text))
          throw httpError(409, '这条约定已经保存。')
        if (body.id) {
          const note = project.notes.find((n: { id: string }) => n.id === body.id)
          if (!note) throw httpError(404, '记忆不存在')
          Object.assign(note, { text, at: new Date().toISOString() })
        } else {
          if (project.notes.length >= 64) throw httpError(409, '项目记忆最多 64 条，请先整理')
          project.notes.unshift({
            id: randomUUID(),
            text,
            at: new Date().toISOString(),
            source: task.title,
            ...(task.id && { taskId: task.id }),
          })
        }
      }
      if (action === 'save') handleSave()
      else if (action === 'forget')
        project.notes = project.notes.filter((note: { id: string }) => note.id !== body.id)
      else throw httpError(400, '不支持的操作')
      project.version++
      records.save(project)
      memoryChanged?.(root, project.notes)
    }
    return { version: project.version, notes: project.notes }
  }

  function enqueue<T>(go: () => Promise<T>) {
    const result = queue.then(go)
    queue = result.then(
      () => {},
      () => {}
    )
    return result
  }
  return {
    onMemoryChange(listener: typeof memoryChanged) {
      memoryChanged = listener
    },
    file,
    migrate: records.ready,
    async usage(task: Pick<JobRecord, 'workspacePath' | 'id'>) {
      const row = records.load(key(task.workspacePath))
      return (
        row?.reports
          ?.find((r: { taskId: string }) => r.taskId === task.id)
          ?.entries?.map(({ model, usage }: { model: string; usage: unknown }) => ({ model, usage })) || []
      )
    },
    lessons,
    memory(
      workspacePath: string,
      body: { action: string; id?: string; version?: number; text?: string },
      source?: { title?: string; id?: string }
    ) {
      if (!['list', 'save', 'forget'].includes(body.action)) throw httpError(400, '请选择项目记忆操作')
      if (body.action === 'forget' && !body.id) throw httpError(400, '请选择要移除的约定')
      const task = { workspacePath, title: source?.title ?? '手动添加', id: source?.id }
      return enqueue(() => manage(task, body))
    },
  }
}
