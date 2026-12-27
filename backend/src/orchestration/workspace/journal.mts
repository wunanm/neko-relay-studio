import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { sha256 } from './manifest.mts'
import { fail, localDirectory } from './policy.mts'

const validId = /^w-[A-Za-z0-9]{6}$/
const invalid = () => fail('JOURNAL_CORRUPT', '工作区恢复记录无效，请保留现场。')
export const stale = () => fail('STALE_WORKSPACE', '工作区已更新，请重新读取最新版本。')

async function directory(parent: string, name: string, create = false) {
  const dir = path.join(parent, name)
  if (create)
    await mkdir(dir, { mode: 0o700 }).catch((e) => {
      if (e.code !== 'EEXIST') throw e
    })
  return localDirectory(dir)
}

export async function journalIds(store: string) {
  const root = await directory(store, 'members', true)
  return (await readdir(root)).filter((name) => validId.test(name)).sort()
}

export async function readRecord(store: string, id: string, revision?: number) {
  if (!validId.test(id) || typeof id !== 'string') invalid()
  const folder = await directory(await directory(store, 'members'), id)
  if (revision === undefined) {
    const revisions = (await readdir(folder)).filter((n) => /^(0|[1-9]\d*)$/.test(n)).map(Number)
    if (!revisions.length) return null // creation interrupted before first publication
    revision = revisions.reduce((a, b) => Math.max(a, b))
  }
  if (!Number.isSafeInteger(revision) || revision < 0) invalid()
  const file = path.join(await directory(folder, String(revision)), 'record.json')
  if (!(await lstat(file)).isFile()) invalid()
  const { record, digest } = JSON.parse(await readFile(file, 'utf8'))
  if (
    !record ||
    record.id !== id ||
    record.revision !== revision ||
    !validId.test(record.folder) ||
    sha256(JSON.stringify(record)) !== digest
  )
    invalid()
  return record
}

// Publish a complete, nonempty directory under a unique sequence number. Two hosts
// racing for the same revision cannot replace each other's nonempty directory.
export async function publish(
  store: string,
  record: { id: string; folder: string; revision: number },
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  if (!validId.test(record.id) || !validId.test(record.folder)) invalid()
  const folder = await directory(await directory(store, 'members', true), record.id, true)
  const tmp = await mkdtemp(path.join(folder, '.pending-'))
  const dest = path.join(folder, String(record.revision))
  let done = false
  try {
    const digest = sha256(JSON.stringify(record))
    await writeFile(path.join(tmp, 'record.json'), JSON.stringify({ record, digest }), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
      signal,
    })
    signal?.throwIfAborted()
    try {
      await rename(tmp, dest)
    } catch (error) {
      if (await lstat(dest).catch(() => null)) stale()
      throw error
    }
    done = true
  } finally {
    if (!done) await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
  }
}

export function handle(record: {
  pool: string
  folder: string
  id: string
  revision: number
  mode: string
  baseCommit?: string | null
  original: { id: string; baselineHash: string }
  checkpoint: { id: string }
  taskId?: string | null
  memberId?: string | null
}) {
  const { id, revision, mode, baseCommit, original, checkpoint, taskId, memberId } = record
  return Object.freeze({
    id,
    revision,
    mode,
    baseCommit,
    taskId,
    memberId,
    root: path.join(record.pool, record.folder),
    baselineId: original.id,
    baselineHash: original.baselineHash,
    checkpointId: checkpoint.id,
  })
}
