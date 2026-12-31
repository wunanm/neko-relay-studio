// Shared by Inno's private temporary interpreter and the signed Unix previews.
// Always resolve a manifest key through a previously inspected file map. Never
// use a path supplied by an old inventory as a source or destination.
const fs = require('node:fs')
const { createHash } = require('node:crypto')

function digest(file: string, chunk = Buffer.allocUnsafe(128 * 1024)) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    if (!fs.fstatSync(fd).isFile()) throw Error('Unexpected runtime file')
    const hash = createHash('sha256')
    for (let size = fs.readSync(fd, chunk); size; size = fs.readSync(fd, chunk)) {
      hash.update(chunk.subarray(0, size))
    }
    return hash.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}
function inventory(files: Map<string, string>) {
  const chunk = Buffer.allocUnsafe(128 * 1024)
  return Object.fromEntries([...files].map(([name, file]) => [name, digest(file, chunk)]))
}
function verifyFiles(files: Map<string, string>, expected: Record<string, string>) {
  const chunk = Buffer.allocUnsafe(128 * 1024)
  for (const [key, sha] of Object.entries(expected)) {
    const file = files.get(key)
    if (!file || digest(file, chunk) !== sha) throw Error(`Incomplete installation: ${key}`)
  }
}
function retired(
  files: Map<string, string>,
  old: Record<string, string>,
  next: Record<string, string>,
  managed: (key: string) => boolean,
  legacy = (_key: string) => false
) {
  const result = new Map()
  for (const [key, file] of files) {
    if (Object.hasOwn(next, key) || !managed(key)) continue
    if (Object.hasOwn(old, key) ? digest(file) === old[key] : legacy(key)) result.set(key, file)
  }
  return result
}
export = { digest, inventory, verifyFiles, retired }
