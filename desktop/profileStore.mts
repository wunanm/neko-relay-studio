import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, lstatSync } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'

export async function sha(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}
export async function exists(file: string) {
  try {
    await lstat(file)
    return true
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && e.code !== 'ENOENT') throw e
    return false
  }
}
export async function writeJson(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}
export const readJson = async (file: string) =>
  JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
const legacy = 'tasks.json',
  projects = 'tasks.json.projects.json',
  base = 'orchestration.sqlite'
const attachments = '.relay/attachments'
const entries = [legacy, projects, base, attachments]
const active = new Set([
  'running',
  'testing',
  'planning',
  'queued',
  'verifying',
  'cancelling',
  'reconnecting',
])
const resolve = (root: string, name: string) => path.join(root, ...name.split('/'))
const validId = (id: string) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
async function regular(file: string, dir = false) {
  const info = await lstat(file)
  if (dir ? !info.isDirectory() : !info.isFile()) throw Error('迁移目录中包含不支持的链接或文件类型。')
  return info
}
async function files(root: string) {
  const list = []
  await regular(root, true)
  for (const name of [legacy, projects, base]) {
    const file = resolve(root, name)
    if (await exists(file)) {
      await regular(file)
      list.push(name)
    }
  }
  const folder = resolve(root, attachments)
  if (await exists(path.join(root, '.relay'))) await regular(path.join(root, '.relay'), true)
  if (await exists(folder)) {
    await regular(folder, true)
    for (const name of await readdir(folder)) {
      if (!/^[0-9a-f]{32,64}\.(png|jpe?g|webp)$/i.test(name)) throw Error('附件目录中存在未知文件。')
      await regular(path.join(folder, name))
      list.push(`${attachments}/${name}`)
    }
  }
  return list.sort()
}
async function inspect(root: string) {
  let tasks = 0,
    memory = 0,
    busy = 0
  if (await exists(path.join(root, legacy))) {
    const doc = await readJson(path.join(root, legacy))
    const rows = Array.isArray(doc) ? doc : doc.tasks
    const archive: typeof import('../backend/src/legacy/archiveReader.mts') = await import(
      '../backend/src/legacy/archiveReader.mts'
    )
    archive.validateStoredTasks(rows)
    tasks += rows.length
    busy += rows.filter((t: { stage: string }) => ['GPT_WORKING', 'NEKO_WORKING'].includes(t.stage)).length
  }
  let migrated = false
  if (await exists(path.join(root, base))) {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(root, base), { readOnly: true })
    try {
      if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('任务数据库检查未通过。')
      const { verifyTaskStorage } = await import('../backend/src/orchestration/taskStorage.mts')
      const hasTable = (name: string) =>
        !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
      if (
        hasTable('core_project_sources') &&
        db.prepare('SELECT 1 FROM core_project_sources WHERE profile=?').get(legacy)
      ) {
        migrated = true
        memory = Number(
          db.prepare('SELECT COUNT(*) AS count FROM core_project_memory WHERE profile=?').get(legacy)
            ?.count ?? 0
        )
      }
      if (!migrated && !hasTable('core_tasks')) throw Error('任务记录损坏。')
      verifyTaskStorage(db, (task) => {
        if (typeof task.workspacePath !== 'string' || !task.orchestration?.status)
          throw Error('任务记录损坏。')
        if (active.has(task.orchestration.status)) busy++
        tasks++
      })
    } finally {
      db.close()
    }
  }
  if (!migrated && (await exists(path.join(root, projects)))) {
    const rows = await readJson(path.join(root, projects))
    if (!Array.isArray(rows)) throw Error('项目记忆格式错误。')
    memory = rows.reduce((sum, row) => sum + (row.notes?.length || 0), 0)
  }
  return { tasks, memory, busy }
}
async function transfer(source: string, target: string, snapshot: boolean) {
  const list = await files(source)
  await mkdir(target, { recursive: true })
  for (const name of list) {
    const from = resolve(source, name),
      to = resolve(target, name)
    await mkdir(path.dirname(to), { recursive: true })
    if (snapshot && name === base) {
      const { DatabaseSync, backup } = await import('node:sqlite')
      const db = new DatabaseSync(from, { readOnly: true })
      try {
        await backup(db, to)
      } finally {
        db.close()
      }
    } else await copyFile(from, to)
  }
  return list
}
async function fingerprint(folder: string) {
  const results = []
  let bytes = 0
  for (const name of await files(folder)) {
    const file = resolve(folder, name)
    bytes += (await stat(file)).size
    results.push([name, await sha(file)])
  }
  return { bytes, hash: createHash('sha256').update(JSON.stringify(results)).digest('hex') }
}

// Only task data moves between profiles. Account bindings, executable paths and grants stay local.
export function profileStore(profile: string, version: string) {
  const live = path.join(profile, 'data'),
    root = path.join(profile, 'maintenance')
  const backups = path.join(root, 'backups'),
    staged = path.join(root, 'staged'),
    journal = path.join(root, 'switch.json')
  const old = path.join(root, 'before-switch')
  const folder = (id: string) => {
    if (!validId(id)) throw Error('备份编号无效。')
    return path.join(backups, id)
  }
  async function save(reason = 'manual', source = live) {
    const id = randomUUID(),
      dir = folder(id)
    const target = path.join(dir, 'data')
    await mkdir(live, { recursive: true })
    try {
      const names = await transfer(source, target, true)
      if (reason === 'import' && !names.some((name) => [legacy, base, projects].includes(name)))
        throw Error('请选择包含 Neko 任务或项目记录的 data 目录。')
      const record = {
        id,
        version,
        reason,
        createdAt: new Date().toISOString(),
        ...(await inspect(target)),
        ...(await fingerprint(target)),
      }
      if (reason === 'import' && record.busy) throw Error('来源有未结束的任务。请先在原版本暂停或结束任务。')
      await writeJson(path.join(dir, 'backup.json'), record)
      return record
    } catch (e) {
      await rm(dir, { recursive: true, force: true })
      throw e
    }
  }
  async function verify(id: string) {
    const dir = folder(id)
    await regular(dir, true)
    const meta = await readJson(path.join(dir, 'backup.json'))
    const data = path.join(dir, 'data')
    if (meta.id !== id || meta.hash !== (await fingerprint(data)).hash)
      throw Error('备份内容已变化，请选择其他备份。')
    const details = await inspect(data)
    if (details.busy) throw Error('备份含活动任务，请使用任务已暂停或完成的备份。')
    return { ...meta, ...details }
  }
  async function list() {
    if (!(await exists(backups))) return []
    const rows = []
    for (const id of await readdir(backups)) {
      if (!validId(id)) continue
      try {
        rows.push(await readJson(path.join(folder(id), 'backup.json')))
      } catch {}
    }
    return rows.sort((a, b) => String(b.createdAt).localeCompare(a.createdAt))
  }
  async function importData(source: string) {
    if (!path.isAbsolute(source)) throw Error('请选择本机目录。')
    const folder = await realpath(source)
    const data = (await exists(path.join(folder, 'data'))) ? path.join(folder, 'data') : folder
    if (path.resolve(data).toLowerCase() === path.resolve(live).toLowerCase())
      throw Error('这是当前配置目录，请使用创建备份。')
    return save('import', data)
  }
  // Run only after closing the backend. Keep a recoverable original until the new backend boots.
  async function swap(id: string) {
    if ((await exists(journal)) || (await exists(old))) throw Error('上一次数据切换尚未完成。')
    const meta = await verify(id)
    const undo = await save('before-restore')
    if (undo.busy) throw Error('请先暂停或结束正在执行的任务。')
    await rm(staged, { recursive: true, force: true })
    await transfer(path.join(folder(id), 'data'), staged, false)
    if (meta.hash !== (await fingerprint(staged)).hash) throw Error('备份复制不完整。')
    // Native workspaces and immutable checkpoints are machine-local. Never
    // import them from a task backup or follow links in a project copy.
    let keepNative = false
    for (const name of await readdir(live)) {
      if (
        entries.includes(name) ||
        name === `${base}-shm` ||
        name === `${base}-wal` ||
        name === `${base}-journal`
      )
        continue
      if (name === 'native') {
        await regular(path.join(live, name), true)
        keepNative = true
        continue
      }
      if (name === '.relay') {
        const dir = path.join(live, name)
        for (const rel of await readdir(dir)) {
          if (rel === 'attachments') continue
          throw Error('当前 data 目录存在额外的项目文件，请检查后再切换。')
        }
        continue
      }
      const from = path.join(live, name)
      await regular(from)
      await copyFile(from, path.join(staged, name))
    }
    const change = { id, undo: undo.id, keepNative }
    await writeJson(journal, { ...change, phase: 'switching' })
    await rename(live, old)
    await rename(staged, live)
    if (keepNative) await rename(path.join(old, 'native'), path.join(live, 'native'))
    await writeJson(journal, { ...change, phase: 'ready' })
    return undo
  }
  async function recover(force = false) {
    const pending =
      process.platform === 'win32' || process.platform === 'darwin'
        ? lstatSync(journal, { throwIfNoEntry: false })
        : await exists(journal)
    if (!pending) return false
    const state = await readJson(journal)
    if (state.phase === 'committed') {
      await finish()
      return false
    }
    if (state.phase === 'ready' && !force) {
      await writeJson(journal, { ...state, phase: 'booting' })
      return true
    }
    if (await exists(old)) {
      const saved = path.join(old, 'native'),
        local = path.join(live, 'native')
      if (state.keepNative && !(await exists(saved))) {
        await regular(live, true)
        await regular(local, true)
        await rename(local, saved)
      }
      if (await exists(live)) await rename(live, path.join(root, `interrupted-${randomUUID()}`))
      await rename(old, live)
    }
    await rm(journal, { force: true })
    return false
  }
  async function finish() {
    if (!(await exists(journal))) return
    // Never roll back to a partially deleted original after an interrupted cleanup.
    await writeJson(journal, { phase: 'committed' })
    await rm(old, { recursive: true, force: true, maxRetries: 3 })
    await rm(journal, { force: true })
  }
  return { save, verify, list, importData, swap, recover, finish, root, live }
}
