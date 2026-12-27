import { createHash } from 'node:crypto'
import { mkdir, open, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { crc32, deflate, deflateSync } from 'node:zlib'
import { required } from '../../required.mts'
import { changed, type ScanOptions, scanManifest, sha256, type TreeFile } from './manifest.mts'
import { fail } from './policy.mts'

// This pool belongs to one authenticated baseline, including its exclusion policy.
// Never consult the source index, refs, config, object database or Git environment.
export interface GitPool {
  commit: string
  tree: string
  pack: string
  packSha256: string
  indexSha256: string
  storage?: 'compact-v1'
  blobs?: Record<string, [number, number]>
}

const compress = promisify(deflate)
const identity = 'Neko Workspace <workspace@neko.invalid> 946684800 +0000'
type IndexEntry = { oid: string; crc: number; offset: number }
type Entry = { mode: string; oid: string }
type Directory = Map<string, Directory | Entry>

// SHA-1 is only the Git object format. Trust comes from the SHA-256 receipt.
function objectId(kind: string, bytes: Buffer) {
  return createHash('sha1').update(`${kind} ${bytes.length}\0`).update(bytes).digest('hex')
}

export const blobId = (data: Buffer) => objectId('blob', data)

function snapshotTree(files: Record<string, TreeFile>, blobs: Map<string, string>) {
  const root: Directory = new Map()
  const trees = new Map<string, Buffer>()
  const ids = new Set(blobs.values())
  function collision(): never {
    fail('GIT_BASE_INVALID', '基线对象标识冲突。')
  }
  if (ids.size !== blobs.size) collision()
  for (const [name, entry] of Object.entries(files)) {
    const parts = name.split('/')
    const leaf = required(parts.pop(), 'file')
    let dir = root
    for (const part of parts) {
      const next = dir.get(part) ?? new Map<string, Directory | Entry>()
      if (!(next instanceof Map)) collision()
      dir.set(part, next)
      dir = next
    }
    dir.set(leaf, {
      mode: process.platform !== 'win32' && entry.executable ? '100755' : '100644',
      oid: required(blobs.get(entry.sha256), 'blob'),
    })
  }
  function treeId(dir: Directory): string {
    // Git sorts directories as if their names ended with '/' (including prefix collisions).
    const entries = Array.from(dir, ([name, value]) => ({
      key: Buffer.from(value instanceof Map ? `${name}/` : name),
      name,
      value,
    })).sort((a, b) => a.key.compare(b.key))
    const data = Buffer.concat(
      entries.flatMap(({ name, value }) => {
        const { mode, oid } = value instanceof Map ? { mode: '40000', oid: treeId(value) } : value
        return [Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, 'hex')]
      })
    )
    const oid = objectId('tree', data)
    if (ids.has(oid) && !trees.get(oid)?.equals(data)) collision()
    ids.add(oid)
    trees.set(oid, data)
    return oid
  }
  const tree = treeId(root)
  const body = Buffer.from(`tree ${tree}\nauthor ${identity}\ncommitter ${identity}\n\nneko\n`)
  const commit = objectId('commit', body)
  if (ids.has(commit)) collision()
  return { trees, tree, body, commit }
}

// Git pack v2, full objects only. No deltas can refer to another snapshot.
function objectHeader(type: 1 | 2 | 3, length: number) {
  const header = [(type << 4) | (length & 15)]
  for (let n = length >>> 4; n; n >>>= 7) {
    header[header.length - 1] |= 128
    header.push(n & 127)
  }
  return Buffer.from(header)
}

function packIndex(entries: IndexEntry[], checksum: Buffer) {
  const names = 8 + 256 * 4
  const checks = names + entries.length * 20
  const offsets = checks + entries.length * 4
  const index = Buffer.alloc(offsets + entries.length * 4 + 40)
  index.writeUInt32BE(0xff744f63)
  index.writeUInt32BE(2, 4)
  entries.sort((a, b) => (a.oid < b.oid ? -1 : a.oid > b.oid ? 1 : 0))
  let fanout = 0
  for (const [i, { oid, crc, offset }] of entries.entries()) {
    const key = Buffer.from(oid, 'hex')
    while (fanout < key[0]) index.writeUInt32BE(i, 8 + 4 * fanout++)
    key.copy(index, names + i * 20)
    index.writeUInt32BE(crc, checks + i * 4)
    index.writeUInt32BE(offset, offsets + i * 4)
  }
  while (fanout < 256) index.writeUInt32BE(entries.length, 8 + 4 * fanout++)
  checksum.copy(index, index.length - 40)
  createHash('sha1')
    .update(index.subarray(0, -20))
    .digest()
    .copy(index, index.length - 20)
  return index
}

// Fuse packing into the existing consistency pass. Stage everything alongside
// manifest.json so cancellation, concurrent edits and baseline GC stay atomic.
export async function captureGitPool(
  root: string,
  stage: string,
  files: Record<string, TreeFile>,
  blobs: Map<string, string>,
  options: ScanOptions
) {
  const { trees, tree, body, commit } = snapshotTree(files, blobs)
  const hub = path.join(stage, 'git-hub')
  await mkdir(hub, { mode: 0o700 })
  const entries: IndexEntry[] = []
  const ranges: Record<string, [number, number]> = Object.create(null)
  const digest = createHash('sha256')
  const gitDigest = createHash('sha1')
  const header = Buffer.alloc(12)
  header.write('PACK')
  header.writeUInt32BE(2, 4)
  header.writeUInt32BE(blobs.size + trees.size + 1, 8)
  let offset = header.length
  const pending = [header]
  let buffered = offset
  const output = await open(path.join(hub, 'base.pack'), 'wx', 0o600)
  async function flush() {
    const chunk = Buffer.concat(pending, buffered)
    digest.update(chunk)
    gitDigest.update(chunk)
    await output.writeFile(chunk, { signal: options.signal })
    pending.length = 0
    buffered = 0
  }
  async function writeObject(type: 1 | 2 | 3, oid: string, data: Buffer, hash?: string) {
    options.signal?.throwIfAborted()
    const prefix = objectHeader(type, data.length)
    const bytes = data.length > 65536 ? await compress(data) : deflateSync(data)
    if (hash) ranges[hash] = [offset + prefix.length, bytes.length]
    entries.push({ oid, offset, crc: crc32(bytes, crc32(prefix)) })
    offset += prefix.length + bytes.length
    buffered += prefix.length + bytes.length
    pending.push(prefix, bytes)
    if (buffered >= 512 * 1024) await flush()
  }
  try {
    const second = await scanManifest(root, {
      ...options,
      parallelRead: true,
      async onFile(name, data, hash) {
        if (!Object.hasOwn(files, name) || files[name].sha256 !== hash) changed()
        const id = blobs.get(hash)
        if (!id) return
        blobs.delete(hash)
        await writeObject(3, id, data, hash)
      },
    })
    if (blobs.size) changed()
    for (const [id, data] of trees) await writeObject(2, id, data)
    await writeObject(1, commit, body)
    await flush()
    const checksum = gitDigest.digest()
    await output.writeFile(checksum, { signal: options.signal })
    const index = packIndex(entries, checksum)
    await writeFile(path.join(hub, 'base.idx'), index, { flag: 'wx', mode: 0o600, signal: options.signal })
    const gitPool: GitPool = {
      commit,
      tree,
      pack: checksum.toString('hex'),
      packSha256: digest.update(checksum).digest('hex'),
      indexSha256: sha256(index),
      storage: 'compact-v1',
      blobs: ranges,
    }
    return { second, gitPool }
  } finally {
    await output.close()
  }
}
