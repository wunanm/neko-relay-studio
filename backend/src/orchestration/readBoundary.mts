import { executionIntent } from '../../../packages/protocol/index.mts'
import type { JobRecord, StepSpec } from '../contracts.mjs'

// Plan and approval records keep the original instruction. Do not send the
// local exclusion list as a planning hint, or let a template repeat the veto.
export function memberTask(task: JobRecord, node: StepSpec) {
  const s = task.orchestration
  if (!s.planning?.restrictReads) return { view: task, step: node, restricted: false }
  const boundary = executionIntent(task.command).readBoundary
  if (!boundary || s.planning.native || !s.planning.files.length) throw Error('READ_ONLY_INTENT')
  const command = boundary.instruction
  const view = { ...task, command, orchestration: { ...s, planning: { ...s.planning, forbiddenPaths: [] } } }
  return { view, restricted: true, step: node.goal === task.command ? { ...node, goal: command } : node }
}

export function amendmentNote(value: string, conflict: (code: string, message: string) => never) {
  const note = typeof value === 'string' && value.trim()
  if (!note || note.length > 4000) conflict('INVALID_NOTE', '补充需求应为 1 到 4000 字。')
  if (executionIntent(note).readRestricted)
    conflict('READ_ONLY_INTENT', '含禁读要求的补充需求请重新发起，以便在读取前核对范围。')
  return note
}
