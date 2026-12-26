type FileOperation = { kind: string; from: string; to?: string }
import type { StepSpec, JobState } from '../contracts.mjs'
import { reservedFile } from './projectScripts.mjs'

function invalid(message: string): never {
  throw Object.assign(Error(message), { status: 400, code: 'INVALID_FILE_OPERATION' })
}

// Destructive intent comes from the submitted scope, never from a missing
// output or a similarity guess. Every end of a move is separately authorised.
export function requestedOps(
  ops: FileOperation[],
  planning: { native?: boolean; engineering?: boolean; files: string[] }
) {
  if (!planning.native || !planning.engineering || !Array.isArray(ops) || !ops.length || ops.length > 32)
    invalid('删除或重命名需要原生工程和明确的文件范围。')
  const taken = new Set()
  return ops.map((op: FileOperation) => {
    if (!op || !['delete', 'rename'].includes(op.kind)) invalid('未知的文件操作。')
    const rename = op.kind === 'rename'
    if (Object.keys(op).length !== (rename ? 3 : 2) || (!rename && op.to !== undefined))
      invalid('请核对文件操作参数。')
    for (const path of rename ? [op.from, op.to] : [op.from]) {
      if (
        typeof path !== 'string' ||
        !planning.files.includes(path) ||
        reservedFile(path) ||
        taken.has(path.toLowerCase())
      )
        invalid('路径必须在交付范围内，不能重叠或涉及受保护文件。')
      taken.add(path.toLowerCase())
    }
    return { kind: op.kind, from: op.from, ...(rename && { to: op.to }) }
  })
}

export function assignOps(
  ops: FileOperation[],
  nodes: StepSpec[],
  groups?: { file: string; resolver?: string }[]
) {
  return ops.map((op) => {
    const authors = nodes.filter((n) => n.writeScope.includes(op.from))
    const resolver = groups?.find((g) => g.file === op.from)?.resolver
    const owners = authors.filter((n) => n.id !== resolver && (!op.to || n.writeScope.includes(op.to)))
    if (!owners.length) invalid('重命名的来源和目标必须由同一成员负责。')
    if (op.to) {
      const to = op.to
      const dest = nodes.filter((n) => n.writeScope.includes(to))
      if (
        owners.length !== 1 ||
        dest.some((n: StepSpec) => !authors.includes(n)) ||
        (resolver && !dest.some((n) => n.id === resolver))
      )
        invalid('重命名只允许一个执行者，裁决人需要同时获得新旧路径。')
    }
    return { ...op, owner: owners[0].id, ...(resolver && { resolver }) }
  })
}

export const operationsFor = (state: JobState, node: StepSpec) =>
  (state.project?.fileOps ?? []).filter((op) => op.owner === node.id || op.resolver === node.id)

export function checkOpsBase(project: { fileOps?: FileOperation[] }, baseline: Record<string, unknown>) {
  for (const { from, to } of project.fileOps ?? []) {
    if (!baseline[from] || (to && baseline[to] !== null))
      throw Object.assign(Error(`变更源必须存在且新路径尚未占用，请核对 ${from}`), {
        status: 409,
        code: 'FILE_OPERATION_CONFLICT',
      })
  }
}

// A test may only address a path expected to exist after integration.
export function retainedPaths(project: { fileOps?: { from: string }[]; files: string[] }) {
  const removed = new Set(project.fileOps?.map((op) => op.from))
  return project.files.filter((f) => !removed.has(f))
}

// null is a tombstone. Empty strings are valid files. Undefined is never
// accepted as proof that a file was deliberately removed.
export function checkOperations(
  project: {
    fileOps?: FileOperation[]
    files: string[]
    baseline: Record<string, unknown>
    shared?: { file: string; writers: string[] }[]
  },
  files: Record<string, unknown>
) {
  const ops = project.fileOps ?? []
  for (const name of project.files) {
    const op = ops.find((o) => o.from === name)
    if (files[name] === null && op && project.baseline[name]) continue
    if (
      typeof files[name] !== 'string' ||
      op?.to ||
      (op && !project.shared?.some((g) => g.file === name && g.writers.length > 1))
    )
      throw Object.assign(Error(`交付与授权文件操作不符 ${name}`), {
        code: 'INCOMPLETE_DELIVERY',
        status: 409,
      })
  }
}
