import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const week = 7 * 86400000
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
async function inventory(file: string, cutoff: number, entries: Map<string, string>) {
  const stat = await lstat(file, { bigint: true })
  if (stat.isSymbolicLink() || Number(stat.mtimeMs) >= cutoff || (await realpath(file)) !== file) return false
  if (stat.isDirectory()) {
    for (const name of await readdir(file))
      if (!(await inventory(path.join(file, name), cutoff, entries))) return false
  } else if (!stat.isFile() || stat.nlink !== 1n) return false
  entries.set(
    file,
    [stat.dev, stat.ino, stat.birthtimeNs, stat.isDirectory() ? 'directory' : stat.mtimeNs].join(':')
  )
  return true
}
export async function cleanWorkspace(root: string, dryRun: boolean, now = Date.now()) {
  const base = await realpath(root)
  const cutoff = now - week
  const selected: string[] = []
  async function clean(parent: string, name: string, folder: boolean) {
    const file = path.join(parent, name)
    if (path.dirname(file) !== parent || !(await directory(parent))) return
    const info = await lstat(file)
    if (folder ? !info.isDirectory() : !info.isFile()) return
    const entries = new Map<string, string>()
    if (!(await inventory(file, cutoff, entries))) return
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
  for (const name of artifacts) {
    if (staging.test(name) && !artifacts.has(`.neko-retire-${name}.json`)) await clean(build, name, true)
  }
  const relay = path.join(base, '.relay')
  for (const name of await names(relay)) if (name.endsWith('.log')) await clean(relay, name, false)
  return selected
}

if (process.argv[1] && pathToFileURL(await realpath(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2)
  const dryRun = args.length === 1 && args[0] === '--dry-run'
  if (args.length && !dryRun) throw Error('仅支持 --dry-run 预览参数')
  for (const file of await cleanWorkspace(path.resolve(import.meta.dirname, '..'), dryRun))
    console.log(dryRun ? '将清理' : '已清理', file)
}
