import { errorInfo } from '../../errorInfo.mjs'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { contains, fail, localDirectory } from './policy.mjs'
import { changed, contentHash, scanManifest, sha256 } from './manifest.mjs'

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
    protectedPaths,
    includeOutputs,
    signal,
    onProgress,
  }: Pick<import('./manifest.mjs').ScanOptions, 'protectedPaths' | 'includeOutputs' | 'signal'> & {
    parentId?: string | null
    onProgress?: (event: { attempt: number; file: string }) => unknown
  } = {}
) {
  const root = await localDirectory(directory)
  const base = await localDirectory(store)
  if (contains(root, base) || contains(base, root)) fail('STORE_OVERLAP', '基线存储与项目目录必须互相独立。')
  if (parentId !== null && !uuid.test(parentId)) fail('INVALID_PARENT', '父基线 ID 无效。')
  const options = { protectedPaths, includeOutputs, signal }
  for (let attempt = 1; attempt <= 2; attempt++) {
    signal?.throwIfAborted()
    const stage = await mkdtemp(path.join(base, '.capture-'))
    let published = false
    try {
      const objects = path.join(stage, 'objects')
      await mkdir(objects)
      const written = new Set()
      const first = await scanManifest(root, {
        ...options,
        onFile: async (file, data, hash) => {
          if (!written.has(hash)) {
            await writeFile(path.join(objects, hash), data, { flag: 'wx', mode: 0o600, signal })
            written.add(hash)
          }
          await onProgress?.({ attempt, file })
        },
      })
      const second = await scanManifest(root, options)
      if (
        first.baselineHash !== second.baselineHash ||
        JSON.stringify(first.excluded) !== JSON.stringify(second.excluded)
      )
        changed()
      const id = randomUUID()
      const raw = JSON.stringify({ id, parentId, createdAt: new Date().toISOString(), ...first })
      await writeFile(path.join(stage, 'manifest.json'), raw, { flag: 'wx', mode: 0o600, signal })
      signal?.throwIfAborted()
      await rename(stage, path.join(base, id))
      published = true
      return Object.freeze({ id, baselineHash: first.baselineHash, manifestHash: sha256(raw) })
    } catch (error) {
      if (errorInfo(error).code !== 'WORKSPACE_CHANGED' || attempt === 2) throw error
    } finally {
      if (!published) await rm(stage, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

async function regularBytes(file: string) {
  const info = await lstat(file)
  if (!info.isFile() || info.nlink !== 1) corrupt()
  return readFile(file)
}

// A manifest may outlive the initial verification. Recheck every object at
// the point of use, including the single-link invariant for private files.
export async function baselineBytes(
  store: string,
  base: { files: Record<string, import('./manifest.mjs').TreeFile>; id: string },
  file: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  const item = Object.hasOwn(base.files, file) && base.files[file]
  if (!item || !uuid.test(base.id) || !/^[0-9a-f]{64}$/.test(item.sha256)) corrupt()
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
  const result: Awaited<ReturnType<typeof scanManifest>> & { id: string; parentId?: string | null } =
    JSON.parse(raw.toString('utf8'))
  if (result.id !== id || result.baselineHash !== baselineHash || contentHash(result) !== baselineHash)
    corrupt()
  await localDirectory(path.join(dir, 'objects'))
  signal?.throwIfAborted()
  return result
}

export async function loadBaseline(
  store: string,
  receipt: { id: string; baselineHash: string; manifestHash: string },
  { signal }: { signal?: AbortSignal } = {}
) {
  const result = await baselineManifest(store, receipt, { signal })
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
