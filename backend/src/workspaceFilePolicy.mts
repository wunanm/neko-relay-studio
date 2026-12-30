import { businessSource } from '../../packages/protocol/index.mts'
import { protectedFile } from './runtimeSafety.mts'

// Workspace materialization, project browsing and hosted file tools must agree on these limits.
export const singleFileLimit = 256 * 1024

export function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code })
}

export function checkName(name: string) {
  if (/[^\x20-\uffff]|[<>:"/\\|?*]|[ .]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
    fail('INVALID_NAME', `路径无法在 Windows 安全物化：${name}`)
}

const privateName =
  /^(?:\.env|\.?credentials?|\.?secrets?|\.aws$|\.ssh$|\.gnupg$|\.azure$|\.kube$|\.docker$|\.npmrc$|\.pypirc$|\.netrc$|_netrc$|\.git-credentials$|id_(?:rsa|dsa|ecdsa|ed25519)|client_secret|service[-_]account|(?:auth|token|local-paths|aliyun-credentials)\.json(?:[.~_-]|$))|\.(?:pem|key|p12|pfx|jks|keystore|token|secret|mobileprovision|kdbx)(?:[.~_-]|$)/i
const generated = /^(?:node_modules|\.venv|__pycache__|\.cache|coverage|\.pytest_cache)$/i
export const outputs = /^(?:dist|build|out|target)$/i

export function exclusion(name: string, isDirectory: boolean, includeOutputs: string[]) {
  if (/^\.(?:codex|claude|agents)$/i.test(name)) return 'agent-config'
  if (/^(?:\.git$|\.relay$|\.neko|\.hg$|\.svn$)/i.test(name)) return 'metadata'
  if (
    privateName.test(name) &&
    !(!isDirectory && /^(?:credential|secret)/i.test(name) && businessSource(name))
  )
    return 'sensitive'
  if (isDirectory && generated.test(name)) return 'dependency-or-cache'
  if (isDirectory && outputs.test(name) && !includeOutputs.includes(name.toLowerCase())) return 'output'
}

function ordinaryName(name: string, index: number, parts: string[]) {
  try {
    checkName(name)
    return name.length > 0 && !exclusion(name, index < parts.length - 1 || !businessSource(name), [])
  } catch {
    return false
  }
}

export const channelFileAllowed = (relative: string) =>
  typeof relative === 'string' &&
  relative.length > 0 &&
  relative.length <= 512 &&
  relative.split('/').every(ordinaryName) &&
  !protectedFile(relative) &&
  (!/secret|credential/i.test(relative) || businessSource(relative)) &&
  !(
    /(^|\/)\.|[\\:]|id_rsa|\.env|[.](pem|key|pfx|p12|kdbx)$/i.test(relative) ||
    Array.from(relative).some((character) => character.charCodeAt(0) < 32)
  )
