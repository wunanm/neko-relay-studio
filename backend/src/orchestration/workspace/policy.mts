import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

export const limits = Object.freeze({ files: 16000, bytes: 256 * 1024 * 1024, fileBytes: 64 * 1024 * 1024 })
export const policyVersion = 'neko-b0-v1'

import { fail } from '../../workspaceFilePolicy.mts'
export { fail, checkName, outputs, exclusion } from '../../workspaceFilePolicy.mts'

export async function localDirectory(dir: string) {
  if (
    typeof dir !== 'string' ||
    !path.isAbsolute(dir) ||
    /^[/\\]{2}/.test(dir) ||
    !(await lstat(dir)).isDirectory()
  )
    fail('INVALID_ROOT', '请选择已有的本地普通目录。')
  const root = await realpath(dir)
  if (root === path.parse(root).root || /^[/\\]{2}/.test(root))
    fail('INVALID_ROOT', '不支持磁盘根目录或网络路径。')
  return root
}

// Refuse to publish or remove a temporary directory after it has been
// substituted, even if the replacement is an ordinary directory.
export async function issuedDirectory(parent: string, root: string) {
  const first = await lstat(root, { bigint: true })
  function replaced(): never {
    fail('WORKSPACE_REPLACED', '工作目录已被替换。')
  }
  if (!first.isDirectory() || path.dirname(root) !== parent || (await localDirectory(root)) !== root)
    replaced()
  async function stillOwned() {
    try {
      const info = await lstat(root, { bigint: true })
      return (
        info.isDirectory() &&
        info.ino === first.ino &&
        info.dev === first.dev &&
        (await localDirectory(parent)) === parent &&
        (await localDirectory(root)) === root
      )
    } catch {
      return false
    }
  }
  async function assertOwned() {
    if (!(await stillOwned())) replaced()
  }
  return { inode: String(first.ino), stillOwned, assertOwned }
}

export function contains(root: string, file: string) {
  const rel = path.relative(root, file)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)
}
