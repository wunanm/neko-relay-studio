import { realpath } from 'node:fs/promises'
import { httpError } from './storage.mts'

const locks = new Map()
function check(ok: boolean, msg: string) {
  if (!ok) throw httpError(409, msg)
}
export async function gitLock<T>(root: string, fn: () => T) {
  const key = (await realpath(root)).toLowerCase()
  check(!locks.has(key), '工作区正在执行 Git 操作')
  locks.set(key, true)
  try {
    return await fn()
  } finally {
    locks.delete(key)
  }
}
