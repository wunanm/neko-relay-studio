import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { validateWorkspaceFile } from '../handoffBuilder.mts'

const reject = (): never => {
  throw Object.assign(new Error('文件不可用、超出读取上限或读取期间发生变化。'), {
    code: 'INVALID_SOURCE',
    status: 400,
  })
}
function same(a: Stats, b: Stats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeMs === b.ctimeMs &&
    a.mtimeMs === b.mtimeMs &&
    b.isFile() &&
    b.nlink === 1
  )
}
// Never follow a replacement between policy validation and the actual read.
// On systems without O_NOFOLLOW the open handle and both path checks must still match.
export async function readRegularFileBounded(
  root: string,
  rel: string,
  options: { protectedPaths?: string[] },
  limit: number,
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 16 * 1024 * 1024) reject()
  const { absolute } = await validateWorkspaceFile(root, rel, options)
  const before = await lstat(absolute)
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) reject()
  const physical = await realpath(absolute)
  const handle = await open(
    absolute,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    async function verify() {
      signal?.throwIfAborted()
      await validateWorkspaceFile(root, rel, options)
      if (
        !same(before, await handle.stat()) ||
        !same(before, await lstat(absolute)) ||
        physical !== (await realpath(absolute))
      )
        reject()
    }
    await verify()
    const data = Buffer.alloc(before.size)
    let offset = 0
    while (offset < data.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(data, offset, Math.min(65536, data.length - offset), offset)
      if (!bytesRead) reject()
      offset += bytesRead
    }
    await verify()
    return data
  } finally {
    await handle.close()
  }
}
