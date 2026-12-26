import path from 'node:path'
import { lstat, readdir, mkdir, rmdir } from 'node:fs/promises'
import { normalizeRelativePath, validateWorkspaceFile } from '../handoffBuilder.mjs'
import { reservedFile } from './projectScripts.mjs'
import { exclusion } from './workspace/policy.mjs'

function invalid(detail: string) {
  throw Object.assign(Error(detail), { code: 'INVALID_DIRECTORY_OPERATION', status: 400 })
}
const inside = (f: string, dir: string) => f === dir || f.startsWith(`${dir}/`)
const overlap = (a: string, b: string) => inside(a, b) || inside(b, a)
const lower = (s: string) => s.normalize('NFC').toLowerCase()
const missing = (e: { code: string }) => {
  if (e.code !== 'ENOENT') throw e
}

export async function directoryPath(
  root: string,
  relative: string,
  options: { protectedPaths?: string[]; includeOutputs?: string[] }
) {
  // Validate every existing component, including the last directory, with
  // the same junction/physical-root checks as ordinary project files.
  const probe = await validateWorkspaceFile(root, `${relative}/.neko-check-directory`, options)
  const absolute = path.dirname(probe.absolute)
  const info = await lstat(absolute).catch(missing)
  if (info && (!info.isDirectory() || info.isSymbolicLink())) invalid(`目录路径无效 ${relative}`)
  return { absolute, exists: !!info }
}

function ordinary(name: string, folder: boolean, options: { includeOutputs?: string[] }) {
  const parts = normalizeRelativePath(name).split('/')
  if (
    parts.join('/') !== name ||
    reservedFile(name) ||
    parts.some(
      (part, i) =>
        part.startsWith('.') || exclusion(part, folder || i < parts.length - 1, options.includeOutputs ?? [])
    )
  )
    invalid(`请移除目录范围内的隐藏、生成、测试或受保护路径 ${name}`)
}

async function inventory(
  root: string,
  from: string,
  to: string,
  options: { includeOutputs?: string[]; protectedPaths?: string[] }
) {
  for (const f of [from, to]) ordinary(f, true, options)
  const target = await directoryPath(root, to, options)
  if (target.exists) invalid(`目标目录已存在 ${to}`)
  const files: string[] = [],
    dirs: string[] = [],
    seen = new Set()
  async function visit(rel: string) {
    const name = rel ? `${from}/${rel}` : from
    const { absolute, exists } = await directoryPath(root, name, options)
    if (!exists || dirs.length >= 256 || rel.split('/').length > 40)
      invalid(`目录缺失或层级、数量过多 ${name}`)
    dirs.push(rel)
    for (const entry of (await readdir(absolute, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    )) {
      const suffix = rel ? `${rel}/${entry.name}` : entry.name
      const file = `${from}/${suffix}`
      if (seen.has(lower(suffix)) || entry.isSymbolicLink()) invalid(`不支持链接或同名路径 ${file}`)
      seen.add(lower(suffix))
      for (const f of [file, `${to}/${suffix}`]) ordinary(f, entry.isDirectory(), options)
      if (entry.isDirectory()) {
        await visit(suffix)
        continue
      }
      if (!entry.isFile() || files.length >= 16) invalid('请拆分目录，交付路径合计最多 32 项')
      await validateWorkspaceFile(root, file, options)
      files.push(suffix)
    }
  }
  await visit('')
  if (!files.length) invalid('请选择至少包含一个普通源文件的目录。')
  return { from, to, files, dirs }
}

// Resolve an explicit intent before the planner sees it. The hash of the plan
// binds both the exact file pairs and the empty subdirectory topology.
export async function expandDirectories(
  root: string,
  planning: {
    native?: boolean
    engineering?: boolean
    files?: string[]
    directoryOps: { from: string; to: string }[]
    fileOps?: { kind: string; from: string; to?: string }[]
  },
  options = {}
) {
  if (
    !planning.native ||
    !planning.engineering ||
    !Array.isArray(planning.files ?? []) ||
    !Array.isArray(planning.directoryOps) ||
    !planning.directoryOps.length ||
    planning.directoryOps.length > 16
  )
    invalid('目录操作需要原生工程和明确的新旧路径。')
  const roots: string[] = [],
    moves = [],
    files = new Set((planning.files ?? []).map(normalizeRelativePath))
  const ops = planning.fileOps ?? []
  if (!Array.isArray(ops)) invalid('请核对文件操作。')
  const fileOps = [...ops]
  for (const item of planning.directoryOps) {
    if (!item || Object.keys(item).length !== 2) invalid('每个目录操作仅接受 from 和 to。')
    const from = normalizeRelativePath(item.from),
      to = normalizeRelativePath(item.to)
    for (const name of [from, to]) {
      if (roots.some((prior) => overlap(lower(name), prior)))
        invalid('源和目标不能嵌套、重叠或仅大小写不同。')
      roots.push(lower(name))
    }
    const move = await inventory(root, from, to, options)
    moves.push(move)
    for (const suffix of move.files) {
      const pair = { kind: 'rename', from: `${from}/${suffix}`, to: `${to}/${suffix}` }
      files.add(pair.from)
      files.add(pair.to)
      fileOps.push(pair)
    }
  }
  const moved = new Set(fileOps.slice(ops.length).flatMap((op) => [op.from, op.to]))
  for (const f of files)
    if (!moved.has(f) && roots.some((dir) => overlap(lower(f), dir))) invalid(`不能额外覆盖待移动目录 ${f}`)
  return { planning: { ...planning, files: [...files], fileOps }, moves }
}

// Test and live-script stages are private copies. Reflect directory topology
// there too, including empty descendants omitted by ordinary file manifests.
export async function stageDirectories(
  root: string,
  project: { directoryOps?: { from: string; to: string; dirs: string[]; files: string[] }[] }
) {
  for (const { from, to, dirs } of project.directoryOps ?? []) {
    for (const suffix of dirs) {
      const dest = await directoryPath(root, suffix ? `${to}/${suffix}` : to, {})
      await mkdir(dest.absolute, { recursive: true })
    }
    for (const suffix of [...dirs].reverse()) {
      const old = await directoryPath(root, suffix ? `${from}/${suffix}` : from, {})
      if (old.exists) await rmdir(old.absolute)
    }
  }
}

export async function verifyDirectories(
  root: string,
  project: { directoryOps?: { from: string; to: string; dirs: string[]; files: string[] }[] },
  options: { includeOutputs?: string[]; protectedPaths?: string[] },
  final = false
) {
  for (const move of project.directoryOps ?? []) {
    const { from, to } = move
    const found = await inventory(root, final ? to : from, final ? from : to, options)
    if (JSON.stringify([found.dirs, found.files]) !== JSON.stringify([move.dirs, move.files]))
      throw Object.assign(Error(`目录清单已变化 ${from}`), { code: 'WORKSPACE_CHANGED', status: 409 })
  }
}
