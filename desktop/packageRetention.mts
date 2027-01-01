import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { sha } from './profileStore.mts'
import { runtimeLimit } from './runtimeLimit.mts'

type PackageState = {
  version?: string
  installed?: string
  previous?: { source?: string; version?: string }
  source?: string
  pending?: unknown
}
type ManifestLoader = (source: string) => Promise<{
  release: { name: string; version: string; sha256: string; size: number; runtimeSha256?: string }
}>
const validHash = /^[a-f0-9]{64}$/
async function regular(file: string, dir = false) {
  const info = await lstat(file, { bigint: true })
  if (dir ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) throw Error('Unexpected package entry')
  return [info.dev, info.ino, info.size, info.mtimeNs].join(':')
}
async function inspect(root: string, hash: string, load: ManifestLoader) {
  const folder = path.join(root, hash)
  await regular(folder, true)
  if ((await realpath(folder)) !== path.join(await realpath(root), hash))
    throw Error('Unexpected redirection')
  const names = (await readdir(folder)).sort()
  if (
    (names.length !== 2 && names.length !== 3) ||
    !/^Neko-Relay-Studio-\d+\.\d+\.\d+-(?:win-(?:x64|arm64)\.exe|linux-(?:x64|arm64)\.deb|darwin-(?:x64|arm64)\.dmg)$/.test(
      names[0]
    ) ||
    names.at(-1) !== `${names[0]}.update.json` ||
    (names.length === 3 && names[1] !== `${names[0]}.runtime.json`)
  )
    return
  const file = path.join(folder, names[0]),
    source = `${file}.update.json`
  const first = await regular(file),
    second = await regular(source)
  const { release } = await load(source)
  if (release.name !== names[0] || release.sha256 !== hash || release.size !== (await lstat(file)).size)
    return
  // Only the signed manifest can authorize an additional runtime file.
  // Keep legacy two-file packages and never remove unknown sidecars.
  const runtime = release.runtimeSha256
  if (runtime === undefined)
    return names.length === 2
      ? { hash, folder, file, source, first, second, release, sidecar: undefined }
      : undefined
  if (!validHash.test(runtime) || names.length !== 3 || !/\.(deb|dmg)$/.test(file)) return
  const extra = `${file}.runtime.json`
  const identity = await regular(extra)
  if ((await lstat(extra)).size > runtimeLimit || (await sha(extra)) !== runtime) return
  return { hash, folder, file, source, first, second, release, sidecar: { file: extra, identity } }
}
// A profile may be reached through a Windows directory junction. Compare
// both trusted spellings without opening any paths supplied by settings.
function aliasMatches(file: string, declared: unknown, logical: string, canonical: string) {
  if (typeof declared !== 'string' || !path.isAbsolute(declared) || declared.split(/[\\/]/).includes('..'))
    return false
  const relative = path.relative(canonical, file)
  return [canonical, logical].some((root) => path.relative(path.join(root, relative), declared) === '')
}
// Only signed, content-addressed cache entries. Never follow a setting into an external directory.
export async function trimPackages(
  root: string,
  state: PackageState,
  load: ManifestLoader,
  candidate?: { release?: { sha256?: string }; file?: string },
  logicalRoot = root
) {
  const result = { count: 0, bytes: 0 }
  if (
    state.pending ||
    !state.version ||
    !state.installed ||
    !validHash.test(state.installed) ||
    !state.previous?.source
  )
    return result
  if (typeof state.previous.source !== 'string') return result
  await regular(root, true)
  // Only use the original profile spelling to compare old receipts. File I/O stays under root.
  const logical = path.resolve(logicalRoot, 'packages')
  const dir = path.join(await realpath(root), 'packages')
  await regular(dir, true)
  const matches = (file: string, declared: unknown) => aliasMatches(file, declared, logical, dir)
  const live = await inspect(dir, state.installed, load)
  const previousHash = path.basename(path.dirname(state.previous.source))
  if (!live || live.release.version !== state.version || !validHash.test(previousHash)) return result
  const previous = await inspect(dir, previousHash, load)
  if (
    !previous ||
    previous.release.version !== state.previous.version ||
    !matches(previous.source, state.previous.source)
  )
    return result
  const hashes = (await readdir(dir)).filter(
    (hash) => validHash.test(hash) && ![live.hash, previous.hash, candidate?.release?.sha256].includes(hash)
  )
  if (!hashes.length) return result
  for (const item of [live, previous]) if ((await sha(item.file)) !== item.hash) return result
  for (const hash of hashes) {
    try {
      const item = await inspect(dir, hash, load)
      if (
        !item ||
        matches(item.source, state.source) ||
        matches(item.file, candidate?.file) ||
        (await sha(item.file)) !== hash
      )
        continue
      if ((await regular(item.file)) !== item.first || (await regular(item.source)) !== item.second) continue
      if (item.sidecar && (await regular(item.sidecar.file)) !== item.sidecar.identity) continue
      await unlink(item.file)
      if (item.sidecar) await unlink(item.sidecar.file)
      result.count++
      result.bytes += item.release.size
      await unlink(item.source)
      await rmdir(item.folder)
    } catch {
      /* Unknown, incomplete or in-use packages are retried on the next clean boot. */
    }
  }
  return result
}
