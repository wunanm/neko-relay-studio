// Runs from the installer's private temporary directory with the new Electron runtime.
// Never load code, paths or modules from the previous installation.
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { inventory, verifyFiles, retired, digest } = require('./runtime-inventory.cjs')
const marker = 'neko-runtime.json'
const managed =
  /^(?:resources\/app\/(?:(?:desktop|backend|frontend|packages\/protocol)\/|docs\/OSS-NOTICES\.txt$)|locales\/[^/]+\.pak$|[^/]+\.(?:dll|pak|bin)$)/i
const asset = /^frontend\/dist\/assets\/[\w.-]+-[\w-]{8}\.(?:css|js)$/i
const sprite =
  /^frontend\/dist\/sprites\/(?:(?:carbon|claude|fish|gemini|gpt|hydrogen|neko|neon)-[\w-]+|star-gem)\.png$/
const dependency =
  /^frontend\/node_modules\/(?:smol-toml|semver|esbuild|@esbuild\/win32-x64|quickjs-emscripten-core|@jitl\/quickjs-(?:ffi-types|wasmfile-release-sync))\/(?:LICENSE(?:\.md)?|package\.json|semver\.js|esbuild\.exe|(?:dist|lib)\/[\w.-]+\.(?:js|cjs|mjs|wasm))$/

function legacy(name: string) {
  const rel = name.slice('resources/app/'.length)
  return (
    name.startsWith('resources/app/') &&
    (asset.test(rel) ||
      sprite.test(rel) ||
      dependency.test(rel) ||
      /^backend\/src\/codex(?:Text|Stream)\.mjs$/.test(rel))
  )
}
function entries(root: string) {
  const files = new Map()
  function visit(dir: string, prefix: string) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const key = prefix + item.name
      const file = path.join(dir, item.name)
      if (!prefix && item.isDirectory() && !['resources', 'locales'].includes(item.name)) continue
      if (prefix === 'resources/' && item.name !== 'app') continue
      if (item.isSymbolicLink()) throw Error('Unexpected link in runtime')
      if (item.isDirectory()) visit(file, `${key}/`)
      else if (item.isFile()) files.set(key, file)
    }
  }
  visit(root, '')
  return files
}
function manifest(root: string) {
  const files = inventory(entries(root))
  if (!files['neko.exe'] || !files['resources/app/desktop/main.mjs']) throw Error('Incomplete runtime')
  return { product: 'neko-relay-studio', format: 1, files }
}
function previousManifest(files: Map<string, string>) {
  const file = files.get(marker)
  if (!file) return {}
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (data.product !== 'neko-relay-studio' || data.format !== 1 || !data.files)
    throw Error('Invalid previous Neko inventory')
  return data.files
}
function replacement(root: string, next: { product: string; format: number; files: Record<string, string> }) {
  const files = entries(root)
  if (
    next.product !== 'neko-relay-studio' ||
    next.format !== 1 ||
    !next.files?.['neko.exe'] ||
    !next.files['resources/app/desktop/main.mjs']
  )
    throw Error('Invalid Neko inventory')
  verifyFiles(files, next.files)
  return files
}
function reconcile(
  root: string,
  next: { product: string; format: number; files: Record<string, string> },
  upgrade: boolean
) {
  const files = replacement(root, next)
  const old = upgrade ? previousManifest(files) : {}
  const pending = path.join(root, `${marker}.${randomUUID()}`)
  const moves = []
  let archive: string | undefined
  fs.writeFileSync(pending, JSON.stringify(next), { flag: 'wx' })
  try {
    if (upgrade)
      for (const [key, src] of retired(
        files,
        old,
        next.files,
        (name: string) => managed.test(name),
        legacy
      )) {
        // Only retire an unchanged, previously shipped file, or an unambiguous pre-inventory artifact.
        // Never retire a local CLI, profile, or a modified tracked file.
        archive ??= fs.mkdtempSync(path.join(path.dirname(root), 'Neko-retired-'))
        const dest = path.join(archive, key)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.renameSync(src, dest)
        moves.push({ src, dest, key })
      }
    fs.renameSync(pending, path.join(root, marker))
  } catch (error) {
    for (const { src, dest } of moves.reverse()) fs.renameSync(dest, src)
    throw error
  } finally {
    if (fs.existsSync(pending)) fs.unlinkSync(pending)
  }
  // Only discard byte-identical managed binaries after the replacement manifest
  // is durable. Keep unknown legacy files for manual review.
  for (const { dest, key } of moves) {
    if (!Object.hasOwn(old, key)) continue
    try {
      if (!fs.lstatSync(dest).isFile() || fs.realpathSync.native(dest) !== dest || digest(dest) !== old[key])
        continue
      fs.unlinkSync(dest)
      let dir = path.dirname(dest)
      while (dir !== archive) {
        fs.rmdirSync(dir)
        dir = path.dirname(dir)
      }
    } catch {
      // Locked files stay in quarantine. Never fail an already committed upgrade.
    }
  }
  if (archive)
    try {
      fs.rmdirSync(archive)
    } catch {}
  for (const { src } of moves) {
    let dir = path.dirname(src)
    while (dir !== root) {
      try {
        fs.rmdirSync(dir)
      } catch {
        break
      }
      dir = path.dirname(dir)
    }
  }
  return moves.length
}

export = { manifest, reconcile, legacy }
if (require.main === module) {
  const [, , root, file, mode] = process.argv
  if (!path.isAbsolute(root) || !['upgrade', 'fresh'].includes(mode)) throw Error('Invalid installation')
  const count = reconcile(
    fs.realpathSync(root),
    JSON.parse(fs.readFileSync(file, 'utf8')),
    mode === 'upgrade'
  )
  console.log('Retired files', count)
}
