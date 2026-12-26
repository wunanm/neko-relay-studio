import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const stageName = /^payload-[a-zA-Z0-9]{6}$/
const ticketName = /^\.neko-retire-(payload-[a-zA-Z0-9]{6})\.json$/
const locked = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])
const maximumBytes = 32 * 1024

function identity(info: import('node:fs').BigIntStats) {
  return [info.dev, info.ino, info.birthtimeNs].join(':')
}
function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw Error('临时目录或文件核对失败，已停止清理')
}
async function directory(dir: string) {
  const info = await lstat(dir, { bigint: true })
  requireMatch(info.isDirectory() && !info.isSymbolicLink() && (await realpath(dir)) === dir)
  return identity(info)
}
async function buildPath(desktop: string) {
  const build = path.join(await realpath(desktop), 'build')
  await mkdir(build, { recursive: true })
  await directory(build)
  return build
}
async function owned(build: string, stage: { dir: string; identity: string }) {
  requireMatch(path.dirname(stage.dir) === build && stageName.test(path.basename(stage.dir)))
  requireMatch((await directory(stage.dir)) === stage.identity)
}
export async function createStage(desktop: string) {
  const dir = await mkdtemp(path.join(await buildPath(desktop), 'payload-'))
  return { dir, identity: await directory(dir) }
}

async function regular(file: string) {
  const info = await lstat(file, { bigint: true })
  requireMatch(info.isFile() && info.nlink === 1n)
  return info
}
async function inspect(file: string, ticket = false) {
  const info = await regular(file)
  requireMatch(info.size > 0n && info.size <= BigInt(ticket ? maximumBytes : 128 * 1024 * 1024))
  const handle = await open(file, 'r')
  try {
    const id = identity(info)
    requireMatch(identity(await handle.stat({ bigint: true })) === id)
    const data = await handle.readFile()
    requireMatch(identity(await regular(file)) === id && BigInt(data.length) === info.size)
    return { id, value: ticket ? data.toString('utf8') : createHash('sha256').update(data).digest('hex') }
  } finally {
    await handle.close()
  }
}

// Record only closed stages with standalone DLLs identical to our Electron distribution.
async function inventory(desktop: string, stage: { dir: string; identity: string }) {
  const names = await readdir(stage.dir)
  requireMatch(names.length <= 32)
  const dist = path.join(await realpath(desktop), 'node_modules/electron/dist')
  const files = []
  for (const name of names) {
    requireMatch(/^[a-zA-Z0-9_-]+\.dll$/.test(name))
    const file = await inspect(path.join(stage.dir, name))
    requireMatch(file.value === (await inspect(path.join(dist, name))).value)
    files.push({ name, ...file })
  }
  return files
}
function ticketPath(build: string, name: string) {
  return path.join(build, `.neko-retire-${name}.json`)
}
async function defer(desktop: string, stage: { dir: string; identity: string }) {
  const build = await buildPath(desktop)
  await owned(build, stage)
  const name = path.basename(stage.dir)
  const files = await inventory(desktop, stage)
  await owned(build, stage)
  const record = JSON.stringify({ name, identity: stage.identity, files })
  await writeFile(ticketPath(build, name), record, { flag: 'wx', mode: 0o600 })
  console.warn(
    `${name} 尚有 ${files.length} 个文件待回收。解除占用后可执行 npm --prefix desktop run clean:staging。`
  )
}

export async function retireStage(desktop: string, stage: { dir: string; identity: string }) {
  await owned(await buildPath(desktop), stage)
  try {
    await rm(stage.dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
    return true
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || !locked.has(String(error.code)))
      throw error
    await defer(desktop, stage)
    return false
  }
}

async function checkedFile(
  stage: { dir: string; identity: string },
  files: { id: string; name: string; value: string }[],
  name: string
) {
  const expected = files.find((file) => file?.name === name)
  requireMatch(expected && /^[a-zA-Z0-9_-]+\.dll$/.test(name))
  const file = path.join(stage.dir, name)
  const current = await inspect(file)
  requireMatch(expected.id === current.id && expected.value === current.value)
  return file
}
async function recover(build: string, name: string) {
  const ticket = ticketPath(build, name)
  const original = await inspect(ticket, true)
  const record = JSON.parse(original.value)
  requireMatch(record.name === name && Array.isArray(record.files) && record.files.length <= 32)
  // Never take a path from JSON. Only remove files still matching the original complete inventory.
  const stage = { dir: path.join(build, name), identity: record.identity }
  const exists = await lstat(stage.dir).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (exists) {
    await owned(build, stage)
    const files = await inventory(path.dirname(build), stage)
    const names = files.map((file) => file.name)
    for (const file of files) {
      requireMatch(
        record.files.some(
          (saved: { name: string; id: string; value: string }) =>
            saved?.name === file.name && saved.id === file.id && saved.value === file.value
        )
      )
    }
    let held: unknown
    for (const entry of names) {
      await owned(build, stage)
      const file = await checkedFile(stage, record.files, entry)
      try {
        await unlink(file)
      } catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || !locked.has(String(error.code)))
          throw error
        held = error
      }
    }
    await owned(build, stage)
    if (held) throw held
    await rmdir(stage.dir)
  }
  const latest = await inspect(ticket, true)
  requireMatch(latest.id === original.id && latest.value === original.value)
  await unlink(ticket)
}
export async function sweepStages(desktop: string) {
  const build = await buildPath(desktop)
  const pending = []
  for (const file of await readdir(build)) {
    const name = ticketName.exec(file)?.[1]
    if (!name) continue
    try {
      await recover(build, name)
      console.log(`已回收 ${name}`)
    } catch (error) {
      console.warn(
        `保留 ${name} · ${error && typeof error === 'object' && 'code' in error ? error.code : String(error)}`
      )
      pending.push(name)
    }
  }
  return pending
}

// Legacy builds lack tickets. Require an explicit, individually reviewed folder name.
export async function registerLegacyStage(desktop: string, name: string) {
  requireMatch(stageName.test(name))
  const dir = path.join(await buildPath(desktop), name)
  await defer(desktop, { dir, identity: await directory(dir) })
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const desktop = fileURLToPath(new URL('../', import.meta.url))
  const args = process.argv.slice(2)
  if (args.length === 2 && args[0] === '--adopt') await registerLegacyStage(desktop, args[1])
  else if (args.length) throw Error('请指定 --adopt payload-xxxxxx 或省略参数重试已登记的目录')
  if ((await sweepStages(desktop)).length) process.exitCode = 1
}
