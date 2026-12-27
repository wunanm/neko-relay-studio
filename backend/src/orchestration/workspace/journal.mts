import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { sha256 } from './manifest.mts'
import { fail, issuedDirectory, localDirectory } from './policy.mts'

const validId = /^w-[A-Za-z0-9]{6}$/
const invalid = () => fail('JOURNAL_CORRUPT', '工作区恢复记录无效，请保留现场。')
export const stale = () => fail('STALE_WORKSPACE', '工作区已更新，请重新读取最新版本。')

async function directory(parent: string, name: string, create = false) {
  const dir = path.join(parent, name)
  if (create)
    await mkdir(dir, { mode: 0o700 }).catch((e) => {
      if (e.code !== 'EEXIST') throw e
    })
  if ((await localDirectory(dir)) !== dir) invalid()
  return dir
}

export async function journalIds(store: string) {
  const root = await directory(store, 'members', true)
  return (await readdir(root)).filter((name) => validId.test(name)).sort()
}

async function journalBytes(file: string) {
  const st = await lstat(file, { bigint: true })
  if (!st.isFile() || st.nlink !== 1n || st.size > 1024n * 1024n) invalid()
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    async function check() {
      const actual = await fd.stat({ bigint: true })
      if (
        !actual.isFile() ||
        actual.nlink !== 1n ||
        actual.ino !== st.ino ||
        actual.dev !== st.dev ||
        actual.size !== st.size ||
        actual.ctimeNs !== st.ctimeNs ||
        (await realpath(file)) !== file
      )
        invalid()
    }
    await check()
    const result = await fd.readFile('utf8')
    if (Buffer.byteLength(result) !== Number(st.size)) invalid()
    await check()
    return result
  } finally {
    await fd.close()
  }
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
  const { record, digest } = JSON.parse(await journalBytes(file))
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

type Revision = { id: string; folder: string; revision: number }

// Stage outside the member namespace. A flushed file alone is never a
// recovery point. commit() requires the caller's final verified record.
export async function stageRecord(store: string, record: Revision, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (
    !validId.test(record.id) ||
    !validId.test(record.folder) ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 0
  )
    invalid()
  const raw = JSON.stringify(record)
  const bytes = JSON.stringify({ record, digest: sha256(raw) })
  const tmp = await mkdtemp(path.join(store, '.pending-'))
  const lease = await issuedDirectory(store, tmp)
  const file = path.join(tmp, 'record.json')
  let closed = false
  async function discard() {
    if (closed) return
    closed = true
    if (await lease.stillOwned()) await rm(tmp, { recursive: true, force: true, maxRetries: 3 })
  }
  try {
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600, flush: true, signal })
    signal?.throwIfAborted()
  } catch (error) {
    await discard()
    throw error
  }
  async function commit(final: Revision, check?: () => Promise<void>, beforePublish?: () => Promise<void>) {
    signal?.throwIfAborted()
    await check?.()
    if (closed || JSON.stringify(final) !== raw) invalid()
    await lease.assertOwned()
    if ((await readdir(tmp)).length !== 1 || (await journalBytes(file)) !== bytes) invalid()
    const folder = await directory(await directory(store, 'members', true), final.id, true)
    const dest = path.join(folder, String(final.revision))
    await lease.assertOwned()
    signal?.throwIfAborted()
    if (beforePublish) {
      await beforePublish()
      signal?.throwIfAborted()
    }
    try {
      await rename(tmp, dest)
    } catch (error) {
      if (await lstat(dest).catch(() => null)) stale()
      throw error
    }
    closed = true
  }
  return { commit, discard }
}

// Publish only a complete, nonempty revision, never replacing a concurrent one.
export async function publish(store: string, record: Revision, signal?: AbortSignal) {
  const staged = await stageRecord(store, record, signal)
  try {
    await staged.commit(record)
  } finally {
    await staged.discard()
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
