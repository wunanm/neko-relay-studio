// The binary is resolved relative to the trusted host code, never PATH or the
// user's working tree. A source checkout can run without a native compiler.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const nativeFiles = [
  process.platform === 'win32' ? 'nativePool.exe' : 'nativePool',
  'nativePool.build.json',
] as const
export const nativeFolder = 'backend/src/orchestration/workspace'
export const nativeSupported =
  ['darwin', 'linux', 'win32'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch)
export const fingerprint = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

function checked(file: string, limit: number) {
  const info = lstatSync(file)
  if (!info.isFile() || info.nlink !== 1 || info.size > limit || realpathSync.native(file) !== file)
    throw Error('原生工作区组件路径无效。')
  return readFileSync(file)
}

export function pinPoolBuild(directory: string, source?: string) {
  const file = path.join(directory, nativeFiles[0])
  const metadata = JSON.parse(checked(path.join(directory, nativeFiles[1]), 4096).toString('utf8'))
  if (
    metadata.version !== 1 ||
    metadata.platform !== process.platform ||
    metadata.arch !== process.arch ||
    (source && metadata.source !== fingerprint(checked(source, 1024 * 1024))) ||
    metadata.binary !== fingerprint(checked(file, 16 * 1024 * 1024))
  ) {
    throw Error('原生工作区组件与源码或构建摘要不匹配。')
  }
  const expected = metadata.binary
  // Keep the startup digest in the host. A later change to either the
  // executable alone or both files together cannot repin this process.
  return {
    file,
    assertCurrent() {
      if (fingerprint(checked(file, 16 * 1024 * 1024)) !== expected)
        throw Error('工作区原生组件已更换，请重新核验应用后启动。')
    },
  }
}

export function verifyPoolBuild(directory: string, source?: string) {
  return pinPoolBuild(directory, source).file
}

export function installedPool() {
  if (!nativeSupported) return null
  const source = import.meta.url.endsWith('.mts')
  const directory = fileURLToPath(
    new URL(source ? '../../../../.dist-node/backend/src/orchestration/workspace/' : './', import.meta.url)
  )
  if (!existsSync(path.join(directory, nativeFiles[1]))) return null
  return pinPoolBuild(
    directory,
    source ? fileURLToPath(new URL('./nativePool.cc', import.meta.url)) : undefined
  )
}

export function nativeHelper() {
  return installedPool()?.file ?? null
}
