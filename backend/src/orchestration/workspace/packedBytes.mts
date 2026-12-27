import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { type FileHandle, lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { inflateSync } from 'node:zlib'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import type { GitPool } from './gitPool.mts'
import { sha256, type TreeFile } from './manifest.mts'
import { fail, limits, localDirectory } from './policy.mts'

const cacheLimit = 16 * 1024 * 1024
function corrupt(): never {
  fail('BASELINE_CORRUPT', '独立基线对象包校验失败。')
}

// A compact receipt authenticates the offset table as well as both complete
// files. Only inflate a bounded, non-delta object into caller-owned bytes.
function locate(item: TreeFile, pool: GitPool, size: number) {
  const span = pool.blobs?.[item.sha256]
  if (span?.length !== 2 || !Number.isSafeInteger(item.size) || item.size < 0 || item.size > limits.fileBytes)
    corrupt()
  const [start, length] = span
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    start < 13 ||
    length < 8 ||
    length > 2 * limits.fileBytes ||
    start > size - 20 - length
  )
    corrupt()
  return { start, length }
}

function decode(data: Buffer, item: TreeFile) {
  // A valid zlib stream followed by the next object's header must not be
  // accepted as a longer span. Check the actual consumed length as well.
  let result: unknown
  try {
    result = inflateSync(data, { maxOutputLength: Math.max(1, item.size), info: true })
  } catch {
    corrupt()
  }
  if (!result || typeof result !== 'object' || !('engine' in result) || !('buffer' in result)) corrupt()
  const { engine, buffer } = result
  if (
    !engine ||
    typeof engine !== 'object' ||
    !('bytesWritten' in engine) ||
    engine.bytesWritten !== data.length ||
    !Buffer.isBuffer(buffer) ||
    buffer.length !== item.size ||
    sha256(buffer) !== item.sha256
  )
    corrupt()
  return buffer
}

export function unpackBlob(pack: Buffer, pool: GitPool, item: TreeFile) {
  const { start, length } = locate(item, pool, pack.length)
  return decode(pack.subarray(start, start + length), item)
}

async function withFile<T>(
  hub: string,
  name: 'base.pack' | 'base.idx',
  read: (handle: FileHandle, size: number) => Promise<T>
) {
  if ((await localDirectory(hub)) !== hub) corrupt()
  const file = path.join(hub, name)
  const info = await lstat(file, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n || info.size > limits.bytes * 2) corrupt()
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    const check = async () => {
      const current = await handle.stat({ bigint: true })
      if (
        !current.isFile() ||
        current.ino !== info.ino ||
        current.dev !== info.dev ||
        current.nlink !== 1n ||
        current.size !== info.size ||
        (await realpath(file)) !== file
      )
        corrupt()
    }
    await check()
    const bytes = await read(handle, Number(info.size))
    await check()
    return bytes
  } finally {
    await handle.close()
  }
}

async function exact(handle: FileHandle, offset: number, length: number, signal?: AbortSignal) {
  const bytes = Buffer.allocUnsafe(length)
  let done = 0
  while (done < length) {
    signal?.throwIfAborted()
    const result = await handle.read(bytes, done, length - done, offset + done)
    if (!result.bytesRead) corrupt()
    done += result.bytesRead
  }
  return bytes
}

export async function packedBytes(hub: string, pool: GitPool, item: TreeFile, signal?: AbortSignal) {
  return withFile(hub, 'base.pack', async (handle, size) => {
    const { start, length } = locate(item, pool, size)
    const data = await exact(handle, start, length, signal)
    signal?.throwIfAborted()
    return decode(data, item)
  })
}

async function checkedFile(handle: FileHandle, size: number, hash: string, signal?: AbortSignal) {
  if (size <= cacheLimit) {
    const bytes = await exact(handle, 0, size, signal)
    if (sha256(bytes) !== hash) corrupt()
    return bytes
  }
  const digest = createHash('sha256')
  const step = 1024 * 1024
  for (let position = 0; position < size; position += step)
    digest.update(await exact(handle, position, Math.min(step, size - position), signal))
  if (digest.digest('hex') !== hash) corrupt()
}

// The prepared directory is separately checked against every file digest.
// Authenticate both source objects again, without decoding the pack twice.
export async function verifyPackDigests(hub: string, pool: GitPool, signal?: AbortSignal) {
  signal?.throwIfAborted()
  await Promise.all([
    withFile(hub, 'base.idx', (fd, size) => checkedFile(fd, size, pool.indexSha256, signal)),
    withFile(hub, 'base.pack', (fd, size) => checkedFile(fd, size, pool.packSha256, signal)),
  ])
}

export async function verifyPack(
  hub: string,
  pool: GitPool,
  files: Record<string, TreeFile>,
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  await withFile(hub, 'base.idx', (handle, size) => checkedFile(handle, size, pool.indexSha256, signal))
  await withFile(hub, 'base.pack', async (handle, size) => {
    const bytes = await checkedFile(handle, size, pool.packSha256, signal)
    const seen = new Set<string>()
    let lastYield = performance.now()
    for (const item of Object.values(files)) {
      signal?.throwIfAborted()
      if (seen.has(item.sha256)) continue
      // Large compact packs can otherwise occupy the host event loop for
      // thousands of consecutive inflations, delaying cancellation and UI.
      if (bytes && performance.now() - lastYield >= 4) {
        await yieldToHost(undefined, { signal })
        lastYield = performance.now()
      }
      if (bytes) unpackBlob(bytes, pool, item)
      else {
        const { start, length } = locate(item, pool, size)
        decode(await exact(handle, start, length, signal), item)
      }
      seen.add(item.sha256)
    }
    if (!pool.blobs || seen.size !== Object.keys(pool.blobs).length) corrupt()
  })
  signal?.throwIfAborted()
}
