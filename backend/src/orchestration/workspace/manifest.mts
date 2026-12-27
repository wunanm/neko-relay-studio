export type TreeFile = { sha256: string; size: number; executable?: boolean }
export type TreeIndex = { policy: unknown; files: Record<string, TreeFile> }
import { errorInfo } from '../../errorInfo.mts'
import { createHash } from 'node:crypto'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import {
  checkName,
  contains,
  exclusion,
  fail,
  limits,
  localDirectory,
  outputs,
  policyVersion,
} from './policy.mts'

export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
export const changed = () => fail('WORKSPACE_CHANGED', '捕获期间项目发生变化。')

export function contentHash({ policy, files }: TreeIndex) {
  return sha256(
    JSON.stringify([
      policy,
      Object.keys(files)
        .sort()
        .map((name) => {
          const { sha256, size, executable } = files[name]
          return [name, sha256, size, executable]
        }),
    ])
  )
}

export interface ScanOptions {
  protectedPaths?: string[]
  includeOutputs?: string[]
  signal?: AbortSignal
  parallelRead?: boolean
  onFile?: (name: string, data: Buffer, hash: string) => unknown
  onDirectory?: (name: string) => void
}

export async function scanManifest(
  directory: string,
  { protectedPaths = [], includeOutputs = [], signal, parallelRead, onFile, onDirectory }: ScanOptions = {}
) {
  const root = await localDirectory(directory)
  const reserved: string[] = []
  for (const p of protectedPaths.filter(Boolean)) {
    if (!path.isAbsolute(p)) fail('INVALID_POLICY', '受保护路径必须是绝对路径。')
    reserved.push(
      path.resolve(p),
      await realpath(p).catch((e) => {
        if (e.code !== 'ENOENT') throw e
        return path.resolve(p)
      })
    )
  }
  if (reserved.some((p) => contains(p, root))) fail('INVALID_ROOT', '项目位于受保护目录。')
  if (includeOutputs.some((x) => typeof x !== 'string' || !outputs.test(x)))
    fail('INVALID_POLICY', '仅允许显式包含构建输出目录。')
  // Only store project-relative rules. The same policy can be replayed on a relocated tree.
  const protectedRelative = reserved
    .filter((p) => contains(root, p))
    .map((p) => path.relative(root, p).split(path.sep).join('/'))
  const policy = {
    version: policyVersion,
    includeOutputs: [...new Set(includeOutputs.map((x) => x.toLowerCase()))].sort(),
    protectedRelative: [...new Set(protectedRelative)].sort(),
  }
  const files: Record<string, TreeFile> = Object.create(null),
    excluded: { path: string; reason: string }[] = []
  let bytes = 0,
    count = 0
  // Only the final read-only verification uses batches. Collection callbacks
  // keep their original order and never overlap with another callback.
  const batch: { rel: string; read: () => Promise<TreeFile> }[] = []
  let buffered = 0
  async function verifyBatch() {
    const results = await Promise.allSettled(batch.map((item) => item.read()))
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason
      files[batch[i].rel] = result.value
    }
    batch.length = 0
    buffered = 0
  }
  async function collect(rel: string, size: number, read: () => Promise<TreeFile>) {
    if (!parallelRead || onFile || onDirectory) {
      files[rel] = await read()
      return
    }
    if (batch.length && buffered + size > 8 * 1024 * 1024) await verifyBatch()
    batch.push({ rel, read })
    buffered += size
    if (batch.length === 8) await verifyBatch()
  }
  async function visit(dir: string) {
    signal?.throwIfAborted()
    const folder = path.join(root, dir)
    if ((await realpath(folder)) !== folder) changed()
    const seen = new Set()
    for (const name of (await readdir(folder)).sort()) {
      signal?.throwIfAborted()
      checkName(name)
      const key = name.toUpperCase()
      if (seen.has(key)) fail('PATH_COLLISION', `文件名大小写冲突：${name}`)
      seen.add(key)
      const rel = dir ? `${dir}/${name}` : name
      const file = path.join(root, rel)
      const info = await lstat(file)
      function resolveReason() {
        return reserved.some((p) => contains(p, file))
          ? 'protected'
          : exclusion(name, info.isDirectory(), policy.includeOutputs) ||
              (info.isSymbolicLink()
                ? 'link'
                : !info.isFile() && !info.isDirectory()
                  ? 'special'
                  : info.isFile() && info.nlink > 1
                    ? 'hardlink'
                    : null)
      }
      const reason = resolveReason()
      if (reason) {
        excluded.push({ path: rel, reason })
        continue
      }
      if (info.isDirectory()) {
        if (batch.length) await verifyBatch()
        onDirectory?.(rel)
        await visit(rel)
        continue
      }
      bytes += info.size
      if (++count > limits.files || info.size > limits.fileBytes || bytes > limits.bytes)
        fail('BASELINE_LIMIT', `文件或项目超过基线容量限制：${rel}`)
      async function read() {
        signal?.throwIfAborted()
        const handle = await open(file, 'r')
        let data: Buffer
        try {
          const current = await handle.stat()
          if (
            !current.isFile() ||
            current.nlink !== 1 ||
            current.ino !== info.ino ||
            current.dev !== info.dev ||
            current.size !== info.size ||
            (await realpath(file)) !== file
          )
            changed()
          data = await handle.readFile({ signal })
          if (data.length !== info.size) changed()
        } finally {
          await handle.close()
        }
        const entry = { sha256: sha256(data), size: data.length, executable: !!(info.mode & 0o111) }
        await onFile?.(rel, data, entry.sha256)
        return entry
      }
      await collect(rel, info.size, read)
    }
    if (batch.length) await verifyBatch()
  }
  try {
    await visit('')
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(String(errorInfo(error).code))) changed()
    throw error
  }
  const result = { policy, files, excluded, count, bytes }
  return { ...result, baselineHash: contentHash(result) }
}

export function diffManifest(before: TreeIndex, after: TreeIndex & { excluded: { path: string }[] }) {
  if (JSON.stringify(before.policy) !== JSON.stringify(after.policy))
    fail('POLICY_MISMATCH', '基线排除策略不一致。')
  const changes = []
  for (const name of [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].sort()) {
    const a = Object.hasOwn(before.files, name) ? before.files[name] : null
    const b = Object.hasOwn(after.files, name) ? after.files[name] : null
    if (a && b && a.sha256 === b.sha256 && a.executable === b.executable) continue
    if (!b && after.excluded.some((e) => name === e.path || name.startsWith(`${e.path}/`)))
      fail('PATH_EXCLUDED', `原文件现在不可读，无法判定删除：${name}`)
    changes.push({ path: name, type: !a ? 'added' : !b ? 'deleted' : 'modified', before: a, after: b })
  }
  return changes
}
