// Reuse only immutable, verified installers in sibling backups. The live application
// and its package cache are always separate files, as are all manifests and data.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, lstat, mkdir, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha } from '../profileStore.mts'

const backupName = /^before-v\d+\.\d+\.\d+-[a-zA-Z0-9_-]+$/
const packageName = /^Neko-Relay-Studio-(\d+\.\d+\.\d+)-win-x64\.exe$/
const subdir = path.join('UserData', 'maintenance', 'packages')
const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error
  return undefined
}
async function stats(file: string, directory = false) {
  const info = await lstat(file, { bigint: true })
  assert(directory ? info.isDirectory() : info.isFile(), 'Unexpected link or special file')
  assert.equal(await realpath(file), file, 'Unexpected redirection in backup path')
  return info
}
const sameFile = (a: import('node:fs').BigIntStats, b: import('node:fs').BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino
async function metadata(file: string) {
  const info = await stats(file)
  assert(info.size <= 32n * 1024n * 1024n, 'Oversized metadata')
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
}
async function manifest(backup: string) {
  await stats(backup, true)
  const entries = await metadata(path.join(backup, 'UserData-sha256.json'))
  assert(Array.isArray(entries))
  const index = new Map<string, string>()
  for (const { name, sha256 } of entries) {
    const key = name.replaceAll('\\', '/')
    assert(!index.has(key))
    index.set(key, sha256)
  }
  return index
}
async function siblings(
  root: string,
  exclude: string,
  includeArchives = true
): Promise<{ folder: string; index: Map<string, string> }[]> {
  const results = []
  for (const name of (await readdir(root)).sort().reverse()) {
    if (!backupName.test(name) || name.toLowerCase() === exclude.toLowerCase()) continue
    // Earlier releases are managed by the separate legacy archive.
    const [major, minor] = name.slice('before-v'.length).split('.').map(Number)
    if (major < 5 || (major === 5 && minor < 9)) continue
    const folder = path.join(root, name)
    try {
      const index = await manifest(folder)
      results.push({ folder, index })
    } catch {
      /* Unverified or legacy backups cannot supply hard links. */
    }
  }
  if (includeArchives) {
    const archives = path.join(root, 'Archives')
    try {
      await stats(archives, true)
      results.push(...(await siblings(archives, exclude, false)))
    } catch {
      // A missing or redirected archive directory is never a link source.
    }
  }
  return results
}
async function identify(source: string, rel: string) {
  const [dir, name, ...extra] = rel.split(path.sep)
  const version = packageName.exec(name)?.[1]
  if (!version || extra.length || !/^[a-f0-9]{64}$/.test(dir)) return
  const file = path.join(source, rel)
  const info = await stats(file)
  const sidecar = `${file}.update.json`
  const key = `maintenance/packages/${dir}/${name}`
  const data = JSON.parse((await metadata(sidecar)).payload)
  if (
    data.product !== 'neko-relay-studio' ||
    data.platform !== 'win32-x64' ||
    data.name !== name ||
    data.version !== version ||
    data.sha256 !== dir ||
    data.size !== Number(info.size)
  )
    return
  if ((await sha(file)) !== dir) return
  return { key, info, file, rel, hash: dir, side: await sha(sidecar) }
}
function matches(index: Map<string, string>, installer: NonNullable<Awaited<ReturnType<typeof identify>>>) {
  return (
    index.get(installer.key) === installer.hash &&
    index.get(`${installer.key}.update.json`) === installer.side
  )
}
async function previous(
  backups: Awaited<ReturnType<typeof siblings>>,
  installer: NonNullable<Awaited<ReturnType<typeof identify>>>,
  live: import('node:fs').BigIntStats | undefined
) {
  for (const { folder, index } of backups) {
    if (!matches(index, installer)) continue
    try {
      const old = path.join(folder, subdir, installer.rel)
      const info = await stats(old)
      if ((live && sameFile(live, info)) || info.size !== installer.info.size) continue
      const side = `${old}.update.json`
      await stats(side)
      if ((await sha(side)) !== installer.side || (await sha(old)) !== installer.hash) continue
      return { old, info }
    } catch {
      /* Missing, modified or locked prior package: do not trust it. */
    }
  }
}

async function installLink(
  previous: { old: string; info: import('node:fs').BigIntStats },
  target: string,
  current: import('node:fs').BigIntStats | null
) {
  const temp = current ? path.join(path.dirname(target), `.link-${randomUUID()}`) : target
  await stats(path.dirname(target), true)
  try {
    await link(previous.old, temp)
  } catch (error) {
    if (
      ['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'EPERM', 'EACCES', 'ENOSYS', 'EBUSY'].includes(
        error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      )
    )
      return false
    throw error
  }
  let done = false
  try {
    // Revalidate identities after linking, before replacing the verified local copy.
    assert(sameFile(await stats(temp), previous.info))
    if (current) {
      const before = await stats(target)
      assert(sameFile(before, current) && before.nlink === 1n && before.mtimeNs === current.mtimeNs)
      await rename(temp, target)
    }
    done = true
    return true
  } finally {
    if (!done && sameFile(await stats(temp), previous.info)) await unlink(temp)
  }
}

async function listTree(folder: string, rel = ''): Promise<{ name: string; directory: boolean }[]> {
  const location = path.join(folder, rel)
  await stats(location, true)
  const items = []
  for (const item of await readdir(location, { withFileTypes: true })) {
    const name = path.join(rel, item.name)
    assert(item.isDirectory() || item.isFile(), 'Unexpected link in package cache')
    items.push({ name, directory: item.isDirectory() })
    if (item.isDirectory()) items.push(...(await listTree(folder, name)))
  }
  return items
}

async function planFile(ctx: Awaited<ReturnType<typeof prepare>>, rel: string) {
  const source = path.join(ctx.source, rel)
  const info = await stats(source)
  if (!packageName.test(path.basename(source))) return
  let installer: Awaited<ReturnType<typeof identify>>
  try {
    installer = await identify(ctx.source, rel)
  } catch (error) {
    if (ctx.compact) throw error
  }
  if (ctx.compact) {
    assert(
      installer && ctx.index && matches(ctx.index, installer),
      'Snapshot does not match package inventory'
    )
  }
  if (!installer || info.nlink !== 1n) return
  const live = ctx.compact ? await stats(path.join(ctx.live, rel)).catch(missing) : info
  if (live && live.nlink !== 1n) return
  const prior = await previous(ctx.siblings, installer, live)
  if (prior) return { prior, info }
}
async function prepare(base: string, backup: string, compact: boolean) {
  assert(path.isAbsolute(base) && path.isAbsolute(backup))
  const root = path.join(base, 'Backups')
  const name = path.basename(backup)
  assert(backupName.test(name) && path.dirname(backup) === root, 'Expected immediate versioned backup')
  for (const dir of [base, root, backup]) await stats(dir, true)
  const live = path.join(base, subdir)
  const dest = path.join(backup, subdir)
  const source = compact ? dest : live
  const index = compact ? await manifest(backup) : null
  return { live, source, dest, index, compact, siblings: await siblings(root, name) }
}
async function emptyDestination(backup: string) {
  let dir = backup
  for (const segment of subdir.split(path.sep)) {
    dir = path.join(dir, segment)
    if (!(await stats(dir, true).catch(missing))) await mkdir(dir)
    await stats(dir, true)
  }
  assert.equal((await readdir(dir)).length, 0, 'Package backup destination must be empty')
}

// Compact is explicitly scoped to a completed snapshot. Validate the complete
// set of candidates before changing any path. No files are pruned by age.
export async function backupPackages(base: string, backup: string, { compact = false } = {}) {
  const ctx = await prepare(base, backup, compact)
  const counts = { linked: 0, copied: 0, savedBytes: 0 }
  if (!compact && !(await stats(ctx.source, true).catch(missing))) return counts
  const items = await listTree(ctx.source)
  const plans = new Map()
  for (const { name, directory } of items) {
    if (!directory) plans.set(name, await planFile(ctx, name))
  }
  if (!compact) await emptyDestination(backup)
  for (const { name, directory } of items) {
    const target = path.join(ctx.dest, name)
    if (directory) {
      if (!compact) await mkdir(target)
      continue
    }
    const plan = plans.get(name)
    if (plan && (await installLink(plan.prior, target, compact ? plan.info : null))) {
      counts.linked++
      counts.savedBytes += Number(plan.info.size)
    } else if (!compact) {
      const source = path.join(ctx.source, name)
      await stats(source)
      await stats(path.dirname(target), true)
      await copyFile(source, target, constants.COPYFILE_EXCL)
      if (packageName.test(path.basename(name))) counts.copied++
    }
  }
  return counts
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, base, backup, ...rest] = process.argv.slice(2)
  assert(
    ['copy', 'compact'].includes(mode) && base && backup && !rest.length,
    'Usage: backup-packages.mjs copy|compact <absolute base> <absolute backup>'
  )
  console.log(JSON.stringify(await backupPackages(base, backup, { compact: mode === 'compact' })))
}
