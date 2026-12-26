import { timingSafeEqual } from 'node:crypto'
import path from 'node:path'

// Only settings needed to locate the user's runtime and its own login profile.
const systemKey =
  /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|home|homedrive|homepath|userprofile|appdata|localappdata|programfiles(?:\(x86\))?|programw6432|systemdrive|username|lang|lc_\w+|term|colorterm|shell|tz|xdg_(?:config|cache|data)_home|ssl_cert_file|node_extra_ca_certs)$/i
export function childEnv(...allowed: string[]) {
  const keys = new Set(allowed.map((k) => k.toUpperCase()))
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => systemKey.test(key) || keys.has(key.toUpperCase()))
  )
}

export function gitArgs(args: string[]) {
  return [
    '-c',
    `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'core.sshCommand=ssh',
    '-c',
    'commit.gpgSign=false',
    ...args,
  ]
}

const privatePart =
  /^(?:\.git|\.ssh|\.aws|\.gnupg|\.codex|\.dsh|\.kube|\.azure|\.config[\\/]gcloud|\.env(?:\..*)?|\.?credentials(?:\..*)?|\.npmrc|\.netrc|\.gitconfig|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:pem|pfx|p12|key))$/i
export function restricted(file: string) {
  return (
    file.split(/[\\/]/).some((p: string) => privatePart.test(p)) ||
    /(?:^|[\\/])\.config[\\/]gcloud(?:[\\/]|$)/i.test(file)
  )
}
export function protectedFile(file: string) {
  const rel = file.replaceAll('\\', '/')
  return restricted(rel) || /(^|\/)(?:\.relay|\.vscode|\.idea|\.husky)(\/|$)/i.test(rel)
}
export function localWorkspace(file: string) {
  return !/^[\\/]{2}/.test(file.trim()) && !restricted(path.resolve(file.trim()))
}

export function redact(text: string) {
  return String(text)
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[\w-]{12,}/gi, '[已隐藏]')
    .replace(
      /(\bBearer\s+|[\w-]*(?:token|api[_-]?key|password|secret|credential|authorization)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"'&,;]+/gi,
      '$1[已隐藏]'
    )
}

export function sameSecret(candidate: unknown, expected: string) {
  return (
    typeof candidate === 'string' &&
    typeof expected === 'string' &&
    Buffer.byteLength(candidate) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(candidate), Buffer.from(expected))
  )
}
