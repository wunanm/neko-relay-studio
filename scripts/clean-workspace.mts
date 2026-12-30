import { createHash } from 'node:crypto'
import { verifiedRun } from '../desktop/scripts/verificationRetention.mts'
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const week = 7 * 86400000
const extraStage =
  /^(?:qa(?:[-_][\w-]+|\d+)?|flowcheck|cross-v\d+|first-preview(?:-[\w-]+)?|win-installer-[\w-]+|project-[a-zA-Z0-9]{6}|v\d+-(?:tmp|trace)-[a-zA-Z0-9]{6})$/i
type Preview = { path: string; bytes: number; modified: string; digest: string }
type Settings = {
  verification?: string
  keep?: string[]
  preview?: Preview[]
  ageHours?: number
  expected?: Preview[]
}

const staging =
  /^(?:installed-[a-zA-Z0-9]{6}|cloudwave-v\d+|preview-(?:win-)?[a-zA-Z0-9]{6}|payload-[a-zA-Z0-9]{6})$/

async function directory(dir: string) {
  const stat = await lstat(dir)
  return stat.isDirectory() && !stat.isSymbolicLink() && (await realpath(dir)) === dir
}
async function names(dir: string) {
  try {
    return (await directory(dir)) ? await readdir(dir) : []
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

// A recent child, junction, special file or changed inventory protects the whole stage.
// Delete only enumerated entries, never recurse into newly created descendants.
async function inventory(
  file: string,
  cutoff: number,
  entries: Map<string, string>,
  size: { bytes: number }
) {
  if (/(?:^|[.-])(?:pid|lock)$/i.test(path.basename(file))) return false
  const stat = await lstat(file, { bigint: true })
  if (stat.isSymbolicLink() || Number(stat.mtimeMs) >= cutoff || (await realpath(file)) !== file) return false
  if (stat.isDirectory()) {
    for (const name of await readdir(file))
      if (!(await inventory(path.join(file, name), cutoff, entries, size))) return false
  } else if (!stat.isFile() || stat.nlink !== 1n) return false
  if (stat.isFile()) size.bytes += Number(stat.size)
  entries.set(
    file,
    [stat.dev, stat.ino, stat.birthtimeNs, stat.isDirectory() ? 'directory' : stat.mtimeNs].join(':')
  )
  return true
}
export async function cleanWorkspace(
  root: string,
  dryRun: boolean,
  now = Date.now(),
  settings: Settings = {}
) {
  const base = await realpath(root)
  const age = settings.ageHours ?? week / 3600000
  if (!Number.isFinite(age) || age < 1) throw Error('保留时间至少为一小时')
  const cutoff = now - age * 3600000
  const selected: string[] = []
  async function clean(parent: string, name: string, folder: boolean) {
    const file = path.join(parent, name)
    if (path.dirname(file) !== parent || !(await directory(parent))) return
    const info = await lstat(file)
    if (folder ? !info.isDirectory() : !info.isFile()) return
    const entries = new Map<string, string>()
    const size = { bytes: 0 }
    if (!(await inventory(file, cutoff, entries, size))) return
    const digest = createHash('sha256')
      .update(JSON.stringify([...entries]))
      .digest('hex')
    const item = { path: file, bytes: size.bytes, modified: info.mtime.toISOString(), digest }
    settings.preview?.push(item)
    if (settings.expected && !settings.expected.some((e) => e.path === file && e.digest === digest))
      throw Error('目录已变化，请重新预览')
    selected.push(path.relative(base, file))
    if (dryRun) return
    for (const [item, saved] of entries) {
      const stat = await lstat(item, { bigint: true })
      const current = [
        stat.dev,
        stat.ino,
        stat.birthtimeNs,
        stat.isDirectory() ? 'directory' : stat.mtimeNs,
      ].join(':')
      if (current !== saved || stat.isSymbolicLink() || (await realpath(item)) !== item)
        throw Error('清理对象已变化，停止清理')
      if (stat.isDirectory()) await rmdir(item)
      else await unlink(item)
    }
  }
  const build = path.join(base, 'desktop', 'build')
  const artifacts = new Set(await names(build))
  async function retain(parent: string, rows: { name: string; time: number }[]) {
    rows.sort((a, b) => b.time - a.time || a.name.localeCompare(b.name))
    for (const { name } of rows.slice(0, 3)) settings.keep?.push(path.join(parent, name))
    for (const { name } of rows.slice(3)) await clean(parent, name, true)
  }
  const extra = []
  for (const name of artifacts) {
    if (extraStage.test(name) && !artifacts.has(`.neko-retire-${name}.json`)) {
      const info = await lstat(path.join(build, name))
      if (info.isDirectory()) extra.push({ name, time: info.mtimeMs })
    }
    if (staging.test(name) && !artifacts.has(`.neko-retire-${name}.json`)) await clean(build, name, true)
  }
  await retain(build, extra)
  if (settings.verification) {
    const root = path.resolve(settings.verification)
    if (!path.isAbsolute(settings.verification) || root === path.parse(root).root || root === base)
      throw Error('验收根目录无效')
    const groups = new Map<string, { name: string; time: number }[]>()
    for (const name of await names(root)) {
      const run = await verifiedRun(root, name)
      if (!run) continue
      const rows = groups.get(run.category) ?? []
      rows.push(run)
      groups.set(run.category, rows)
    }
    for (const rows of groups.values()) await retain(root, rows)
  }
  const relay = path.join(base, '.relay')
  for (const name of await names(relay)) if (name.endsWith('.log')) await clean(relay, name, false)
  return selected
}

if (process.argv[1] && pathToFileURL(await realpath(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2)
  const apply = args.find((a) => a.startsWith('--apply='))?.slice(8)
  const age = args.find((a) => a.startsWith('--age-hours='))?.split('=')[1]
  if (
    args.some((a) => !/^--(?:dry-run|age-hours=\d+|apply=[a-f0-9]{16})$/.test(a)) ||
    (apply && args.includes('--dry-run'))
  )
    throw Error('支持 --dry-run、--age-hours=N、--apply=预览编号')
  const base = path.resolve(import.meta.dirname, '..')
  const root = path.basename(base) === '.dist-node' ? path.dirname(base) : base
  const verification =
    process.env.NEKO_VERIFICATION_ROOT ||
    path.resolve(
      root,
      process.env.NEKO_VERIFY_IN_TREE === '1' ? 'desktop/build/verification' : '../Verification'
    )
  const preview: Preview[] = [],
    keep: string[] = []
  const options = { verification, ageHours: age ? Number(age) : undefined }
  const now = Date.now()
  await cleanWorkspace(root, true, now, { ...options, preview, keep })
  for (const name of keep) console.log('保留恢复点', name)
  for (const row of preview) console.log('可清理', row.path, row.bytes, 'bytes', row.modified)
  const key = createHash('sha256')
    .update(JSON.stringify([options, preview]))
    .digest('hex')
    .slice(0, 16)
  console.log(
    '共',
    preview.length,
    '项，预计可释放',
    preview.reduce((n, r) => n + r.bytes, 0),
    'bytes'
  )
  if (apply) {
    if (key !== apply) throw Error('预览已变化，请重新核对。')
    for (const file of await cleanWorkspace(root, false, now, { ...options, expected: preview }))
      console.log('已清理', file)
  } else if (preview.length)
    console.log(`核对后执行 npm run clean --${age ? ` --age-hours=${age}` : ''} --apply=${key}`)
}
