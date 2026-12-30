import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'

const privatePath =
  /(?:^|\/)(?:\.relay|\.git-credentials|\.npmrc|\.netrc|\.env(?!\.example$)(?:\..*)?|(?:credentials?|secrets?|tokens?|auth)\.json|(?:tasks\.json|local-paths\.json)|[^/]+\.(?:pfx|p12|pem|key|sqlite(?:-(?:wal|shm))?))(?=\/|$)/i
// Emit only counts and file coordinates. Never print a matched value.
const keyMaterial =
  /(?:-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s*[A-Za-z0-9+/=]{16,}|\b(?:github_pat_[A-Za-z0-9_]{60,}|gh[opusr]_[A-Za-z0-9]{34,}|sk-(?:proj-)?[A-Za-z0-9_-]{30,}|AKIA[A-Z0-9]{16})\b)/
export function risky(name: string, body: string) {
  return privatePath.test(name.replaceAll('\\', '/')) || keyMaterial.test(body)
}
export function review(root: string) {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
  const hits: string[] = []
  for (const name of files) {
    const file = path.resolve(root, name)
    if (!file.startsWith(root + path.sep)) throw Error('Unexpected source path')
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isFile() || privatePath.test(name)) {
      hits.push(name)
      continue
    }
    if (/\.(?:webp|png|gif|ico|woff2?|jpg|jpeg|onnx|wasm|ttf|icns)$/i.test(name)) continue
    if (stat.size > 32 * 1024 * 1024 || risky(name, readFileSync(file, 'utf8'))) hits.push(name)
  }
  if (!files.length || hits.length) throw Error(`需要人工检查的源码路径 ${JSON.stringify(hits)}`)
  return files.length
}
if (import.meta.main) console.log('Source files checked', review(path.resolve(import.meta.dirname, '..')))
