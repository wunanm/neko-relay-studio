import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { promisify } from 'node:util'
import path from 'node:path'
import os from 'node:os'
const execute = promisify(execFile)
export async function acpHelp(file: string, environment: (cwd: string) => NodeJS.ProcessEnv) {
  if (!file) return ''
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'neko-acp-probe-'))
  try {
    const { stdout, stderr } = await execute(file, ['acp', '--help'], {
      cwd,
      env: environment(cwd),
      timeout: 3000,
      windowsHide: true,
      maxBuffer: 131072,
    })
    return `${stdout}\n${stderr}`
  } catch {
    return ''
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
  }
}
