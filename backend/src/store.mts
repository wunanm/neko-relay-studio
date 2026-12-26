import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorInfo } from './errorInfo.mjs'

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export const DEFAULT_DATA_FILE = path.join(PROJECT_ROOT, 'data', 'tasks.json')

import {
  catSeat,
  catTiers,
  catVariants,
  NEKO_MODEL_CATALOG,
  NEKO_MODELS,
} from './orchestration/drivers/antigravity/models.mjs'

export { catSeat, catTiers, catVariants, NEKO_MODEL_CATALOG, NEKO_MODELS }

import { DEFAULT_GPT_MODEL_CATALOG, REASONING_EFFORTS } from './orchestration/drivers/codex/models.mjs'

export { DEFAULT_GPT_MODEL_CATALOG, REASONING_EFFORTS }
export function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}

export async function atomicWriteJson(filePath: string, value: unknown) {
  const directory = path.dirname(filePath)

  await mkdir(directory, { recursive: true })

  const temporary = path.join(directory, `.settings-${process.pid}-${randomUUID()}.tmp`)

  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      flush: true,
      mode: 0o600,
    })

    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, filePath)
        break
      } catch (error) {
        if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(String(errorInfo(error).code))) throw error
        await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt))
      }
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}
