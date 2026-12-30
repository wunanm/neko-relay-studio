// Process-local only. The checkout may be a junction on a nearly full system disk.
import { mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
const source = realpathSync(path.resolve(import.meta.dirname, '../..'))
const project = path.basename(source) === '.dist-node' ? path.dirname(source) : source
// Installed native workspaces must never be nested inside a Git checkout.
// Lightweight module tests can opt into a sandbox-writable in-tree scratch.
const custom = process.env.NEKO_VERIFICATION_ROOT
if (custom && (!path.isAbsolute(custom) || path.parse(custom).root === path.resolve(custom)))
  throw Error('验收目录必须是独立的绝对路径')
export const verificationRoot = custom
  ? path.resolve(custom)
  : path.join(
      project,
      process.env.NEKO_VERIFY_IN_TREE === '1' ? 'desktop/build/verification' : '../Verification'
    )
export const scratch = path.join(verificationRoot, 'temp')
mkdirSync(scratch, { recursive: true })
for (const key of ['TMP', 'TEMP', 'TMPDIR']) process.env[key] = scratch
