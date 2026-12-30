import { lstat, readdir, realpath, rm, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'

export const verificationMarker = '.neko-complete'
export const verificationName = /^(merge-ui|adapter-ui|conversation-ui)-[A-Za-z0-9]{6}$/
export async function verifiedRun(root: string, name: string) {
  const category = verificationName.exec(name)?.[1]
  if (!category || !path.isAbsolute(root) || path.resolve(root) === path.parse(root).root) return
  const dir = path.join(root, name)
  const marker = path.join(dir, verificationMarker)
  try {
    if ((await realpath(root)) !== root || !(await lstat(dir)).isDirectory() || (await realpath(dir)) !== dir)
      return
    const stat = await lstat(marker)
    if (
      stat.isFile() &&
      stat.nlink === 1 &&
      stat.size === name.length &&
      (await readFile(marker, 'utf8')) === name
    )
      return { category, name, time: stat.mtimeMs }
  } catch {}
}

// Only prune completed, explicitly marked private profiles created by the matching
// verifier. Older evidence sets and interrupted jobs do not carry this marker.
export async function finishVerification(folder: string, maxBackups: number, root: string, markOnly = false) {
  const name = path.basename(folder)
  const category = /^(merge-ui|adapter-ui|conversation-ui)-[A-Za-z0-9]{6}$/.exec(name)?.[1]
  if (
    !category ||
    !Number.isSafeInteger(maxBackups) ||
    maxBackups < 1 ||
    maxBackups > 100 ||
    path.dirname(folder) !== root
  )
    throw Error('Invalid verification directory')
  async function checked(dir: string) {
    if (!(await lstat(dir)).isDirectory() || (await realpath(dir)) !== dir) throw Error('Unexpected link')
  }
  await checked(root)
  await checked(folder)
  const marker = '.neko-complete'
  await writeFile(path.join(folder, marker), name, { flag: 'wx' })
  if (markOnly) return
  const candidates = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith(`${category}-`) ||
      !/^(merge-ui|adapter-ui|conversation-ui)-[A-Za-z0-9]{6}$/.test(entry.name)
    )
      continue
    const dir = path.join(root, entry.name)
    const file = path.join(dir, marker)
    try {
      await checked(dir)
      const info = await lstat(file)
      if (
        info.isFile() &&
        info.nlink === 1 &&
        info.size === entry.name.length &&
        (await readFile(file, 'utf8')) === entry.name
      )
        candidates.push({ dir, time: info.mtimeMs })
    } catch {}
  }
  const old = candidates
    .filter((c) => c.dir !== folder)
    .sort((a, b) => b.time - a.time)
    .slice(maxBackups - 1)
  for (const { dir } of old) {
    await checked(dir)
    const items = await readdir(dir, { withFileTypes: true, recursive: true })
    if (
      items.some(
        (item) => (!item.isDirectory() && !item.isFile()) || /(?:^|[.-])(?:pid|lock)$/i.test(item.name)
      )
    )
      continue
    if ((await readFile(path.join(dir, marker), 'utf8')) !== path.basename(dir)) continue
    await rm(dir, { recursive: true, maxRetries: 3 })
  }
}
