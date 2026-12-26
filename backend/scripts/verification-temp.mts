// Process-local only. The checkout may be a junction on a nearly full system disk.
import { mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
const project = realpathSync(path.resolve(import.meta.dirname, '../..'))
// Installed native workspaces must never be nested inside a Git checkout.
// Lightweight module tests can opt into a sandbox-writable in-tree scratch.
export const verificationRoot = path.join(
  project,
  process.env.NEKO_VERIFY_IN_TREE === '1' ? 'desktop/build/verification' : '../Verification'
)
export const scratch = path.join(verificationRoot, 'temp')
mkdirSync(scratch, { recursive: true })
for (const key of ['TMP', 'TEMP', 'TMPDIR']) process.env[key] = scratch
