import { tryNativeCapture } from './nativePool.mts'
import { errorInfo } from '../../errorInfo.mts'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { blobId, captureGitPool, type GitPool } from './gitPool.mts'
import { packedBytes, verifyPack } from './packedBytes.mts'
import { contains, fail, limits, issuedDirectory, localDirectory } from './policy.mts'
import { changed, contentHash, scanManifest, sha256 } from './manifest.mts'

type Receipt = { id: string; baselineHash: string; manifestHash: string }
type Manifest = Awaited<ReturnType<typeof scanManifest>> & {
  id: string
  parentId?: string | null
  gitPool?: GitPool
}
const captured = new WeakMap<Receipt, Manifest>()

function pin(receipt: Receipt, base: Manifest) {
  for (const name of Object.keys(base.files)) Object.freeze(base.files[name])
  Object.freeze(base.files)
  Object.freeze(base.policy.includeOutputs)
  Object.freeze(base.policy.protectedRelative)
  Object.freeze(base.policy)
  if (base.gitPool?.blobs) {
    for (const hash of Object.keys(base.gitPool.blobs)) Object.freeze(base.gitPool.blobs[hash])
    Object.freeze(base.gitPool.blobs)
    Object.freeze(base.gitPool)
  }
  for (const item of base.excluded) Object.freeze(item)
  Object.freeze(base.excluded)
  captured.set(receipt, Object.freeze(base))
}

// Re-use only an in-memory, immutable snapshot with the exact receipt object
// the host just minted. Reopen and authenticate the manifest each time. The
// object pack and member files are independently checked during checkout.
export async function checkoutManifest(store: string, receipt: Receipt, signal?: AbortSignal) {
  const cached = captured.get(receipt)
  if (!cached) return { baseline: await baselineManifest(store, receipt, { signal }), checkedNames: false }
  const folder = path.join(store, receipt.id)
  if ((await localDirectory(folder)) !== folder) corrupt()
  if (sha256(await regularBytes(path.join(folder, 'manifest.json'))) !== receipt.manifestHash) corrupt()
  signal?.throwIfAborted()
  return { baseline: cached, checkedNames: true }
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
function corrupt(): never {
  throw fail('BASELINE_CORRUPT', '基线或文件内容校验失败。')
}

// The caller owns the private store and persists the receipt outside member workspaces.

export async function captureBaseline(
  directory: string,
  store: string,
  {
    parentId = null,
    compactCheckpoint = false,
    protectedPaths,
    includeOutputs,
    signal,
    onProgress,
  }: Pick<import('./manifest.mts').ScanOptions, 'protectedPaths' | 'includeOutputs' | 'signal'> & {
    parentId?: string | null
    compactCheckpoint?: boolean
    onProgress?: (event: { attempt: number; file: string }) => unknown
  } = {}
) {
  const [root, base] = await Promise.all([localDirectory(directory), localDirectory(store)])
  if (contains(root, base) || contains(base, root)) fail('STORE_OVERLAP', '基线存储与项目目录必须互相独立。')
  if (parentId !== null && !uuid.test(parentId)) fail('INVALID_PARENT', '父基线 ID 无效。')
  const options = { protectedPaths, includeOutputs, signal }
  // A .git file may identify a linked checkout. Never follow or parse it.
  const metadata =
    (parentId === null || compactCheckpoint) &&
    (await lstat(path.join(root, '.git')).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    }))
  for (let attempt = 1; attempt <= 2; attempt++) {
    signal?.throwIfAborted()
    const stage = await mkdtemp(path.join(base, '.capture-'))
    const { stillOwned, assertOwned } = await issuedDirectory(base, stage)
    let published = false
    try {
      const isGit = !!metadata && (metadata.isFile() || metadata.isDirectory())
      const accelerated = isGit && !onProgress ? await tryNativeCapture(root, stage, options) : null
      async function standard() {
        const objects = path.join(stage, 'objects')
        const written = new Set<string>()
        const blobs = isGit ? new Map<string, string>() : null
        if (!blobs) await mkdir(objects)
        const first = await scanManifest(root, {
          ...options,
          parallelRead: !!blobs && !onProgress,
          onFile: async (file, data, hash) => {
            if (!written.has(hash)) {
              if (blobs) blobs.set(hash, blobId(data))
              else await writeFile(path.join(objects, hash), data, { flag: 'wx', mode: 0o600, signal })
              written.add(hash)
            }
            if (onProgress) {
              await onProgress({ attempt, file })
              await assertOwned()
            }
          },
        })
        const { second, gitPool } = blobs
          ? await captureGitPool(root, stage, first.files, blobs, options)
          : { second: await scanManifest(root, options), gitPool: undefined }
        if (
          first.baselineHash !== second.baselineHash ||
          JSON.stringify(first.excluded) !== JSON.stringify(second.excluded)
        )
          changed()
        return { first, gitPool }
      }
      const { first, gitPool } = accelerated ?? (await standard())
      await assertOwned()
      const id = randomUUID()
      const fields = { id, parentId, createdAt: new Date().toISOString() }
      // The independently verified helper already encoded the large files and
      // blobs maps. Preserve that JSON, adding only the host's own metadata.
      const header = {
        ...fields,
        policy: first.policy,
        excluded: first.excluded,
        baselineHash: first.baselineHash,
      }
      const raw = accelerated
        ? `${JSON.stringify(header).slice(0, -1)},${accelerated.raw.slice(1)}`
        : JSON.stringify({ ...fields, ...first, gitPool })
      const bytes = Buffer.from(raw)
      const receipt = Object.freeze({ id, baselineHash: first.baselineHash, manifestHash: sha256(bytes) })
      if (accelerated) pin(receipt, { id, parentId, ...first, gitPool })
      await writeFile(path.join(stage, 'manifest.json'), bytes, { flag: 'wx', mode: 0o600, signal })
      signal?.throwIfAborted()
      await assertOwned()
      await rename(stage, path.join(base, id))
      published = true
      return receipt
    } catch (error) {
      if (errorInfo(error).code !== 'WORKSPACE_CHANGED' || attempt === 2) throw error
    } finally {
      if (!published && (await stillOwned())) await rm(stage, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

export async function regularBytes(file: string, limit = limits.bytes * 2) {
  const info = await lstat(file, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n || info.size > limit) corrupt()
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    async function check() {
      const current = await fd.stat({ bigint: true })
      if (
        !current.isFile() ||
        current.nlink !== 1n ||
        current.ino !== info.ino ||
        current.dev !== info.dev ||
        current.size !== info.size ||
        (await realpath(file)) !== file
      )
        corrupt()
    }
    await check()
    const result = await fd.readFile()
    if (BigInt(result.length) !== info.size) corrupt()
    await check()
    return result
  } finally {
    await fd.close()
  }
}

// A manifest may outlive the initial verification. Recheck every object at
// the point of use, including the single-link invariant for private files.
export async function baselineBytes(
  store: string,
  base: { files: Record<string, import('./manifest.mts').TreeFile>; id: string; gitPool?: GitPool },
  file: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  const item = Object.hasOwn(base.files, file) && base.files[file]
  if (!item || !uuid.test(base.id) || !/^[0-9a-f]{64}$/.test(item.sha256)) corrupt()
  if (base.gitPool?.storage === 'compact-v1')
    return packedBytes(path.join(store, base.id, 'git-hub'), base.gitPool, item, signal)
  const data = await regularBytes(path.join(store, base.id, 'objects', item.sha256))
  if (data.length !== item.size || sha256(data) !== item.sha256) corrupt()
  return data
}

// Verify the externally pinned receipt, never an untrusted checksum from the same file.

export async function baselineManifest(
  store: string,
  { id, baselineHash, manifestHash }: { id: string; baselineHash: string; manifestHash: string },
  { signal }: { signal?: AbortSignal } = {}
) {
  if (typeof id !== 'string' || !uuid.test(id)) corrupt()
  const dir = await localDirectory(path.join(await localDirectory(store), id))
  const raw = await regularBytes(path.join(dir, 'manifest.json'))
  if (sha256(raw) !== manifestHash) corrupt()
  const result: Awaited<ReturnType<typeof scanManifest>> & {
    id: string
    parentId?: string | null
    gitPool?: GitPool
  } = JSON.parse(raw.toString('utf8'))
  if (result.id !== id || result.baselineHash !== baselineHash || contentHash(result) !== baselineHash)
    corrupt()
  if (result.gitPool?.storage && result.gitPool.storage !== 'compact-v1') corrupt()
  const objects = path.join(dir, result.gitPool?.storage ? 'git-hub' : 'objects')
  if ((await localDirectory(objects)) !== objects) corrupt()
  signal?.throwIfAborted()
  return result
}

export async function loadBaseline(
  store: string,
  receipt: { id: string; baselineHash: string; manifestHash: string },
  { signal }: { signal?: AbortSignal } = {}
) {
  const result = await baselineManifest(store, receipt, { signal })
  if (result.gitPool?.storage === 'compact-v1') {
    await verifyPack(path.join(store, result.id, 'git-hub'), result.gitPool, result.files, signal)
    return result
  }
  const objects = path.join(store, result.id, 'objects')
  const verified = new Set()
  for (const { sha256: hash, size } of Object.values(result.files)) {
    signal?.throwIfAborted()
    if (verified.has(hash)) continue
    if (!/^[a-f0-9]{64}$/.test(hash)) corrupt()
    const data = await regularBytes(path.join(objects, hash))
    if (data.length !== size || sha256(data) !== hash) corrupt()
    verified.add(hash)
  }
  return result
}
