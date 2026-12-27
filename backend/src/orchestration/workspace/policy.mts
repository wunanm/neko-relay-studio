import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

export const limits = Object.freeze({ files: 16000, bytes: 256 * 1024 * 1024, fileBytes: 64 * 1024 * 1024 })
export const policyVersion = 'neko-b0-v1'

export function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code })
}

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

export function checkName(name: string) {
  if (/[^\x20-\uffff]|[<>:"/\\|?*]|[ .]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
    fail('INVALID_NAME', `路径无法在 Windows 安全物化：${name}`)
}

const privateName =
  /^(?:\.env|\.?credentials?|\.?secrets?|\.aws$|\.ssh$|\.gnupg$|\.azure$|\.kube$|\.docker$|\.npmrc$|\.pypirc$|\.netrc$|_netrc$|\.git-credentials$|id_(?:rsa|dsa|ecdsa|ed25519)|client_secret|service[-_]account|(?:auth|token|local-paths|aliyun-credentials)\.json$)|\.(?:pem|key|p12|pfx|jks|keystore|token|secret|mobileprovision)$/i
const generated = /^(?:node_modules|\.venv|__pycache__|\.cache|coverage|\.pytest_cache)$/i
export const outputs = /^(?:dist|build|out|target)$/i

export function exclusion(name: string, isDirectory: boolean, includeOutputs: string[]) {
  if (/^\.(?:codex|claude|agents)$/i.test(name)) return 'agent-config'
  if (/^(?:\.git$|\.relay$|\.neko|\.hg$|\.svn$)/i.test(name)) return 'metadata'
  if (privateName.test(name)) return 'sensitive'
  if (isDirectory && generated.test(name)) return 'dependency-or-cache'
  if (isDirectory && outputs.test(name) && !includeOutputs.includes(name.toLowerCase())) return 'output'
}
