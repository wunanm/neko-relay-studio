import type { BatchRun } from './verification-evidence.mjs'
// Explicit live entry. Never retry a failed paid delivery in the same batch.
import { verificationRoot } from './verification-temp.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'

assert.deepEqual(process.argv.slice(2), ['--live'])
const root = await mkdtemp(path.join(verificationRoot, 'double-'))
const source = path.join(import.meta.dirname, '../src')
async function version() {
  const hash = createHash('sha256')
  for (const f of (await readdir(source, { recursive: true })).sort()) {
    if (f.endsWith('.mjs') && !f.endsWith('.test.mjs'))
      hash.update(f).update(await readFile(path.join(source, f)))
  }
  return hash.digest('hex')
}
const batch = { runtime: await version(), start: Date.now(), runs: [] as BatchRun[] }
console.log('RUN', root, batch.runtime)
for (const [name, ...args] of [
  ['verify-multimodule-live', '--live', '--double'],
  ['verify-lifecycle-live', '--live', '--double'],
  ['stability-run', '--series'],
]) {
  assert.equal(await version(), batch.runtime)
  const start = Date.now(),
    child = spawn(process.execPath, [path.join(import.meta.dirname, `${name}.mjs`), ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
  let text = ''
  child.stdout.on('data', (data) => {
    text += data
    process.stdout.write(data)
  })
  const [code, signal] = await once(child, 'exit')
  const dir = text
    .split(/\r?\n/)
    .find((x) => x.startsWith(verificationRoot))
    ?.split(' ')[0]
  batch.runs.push({ name, start, end: Date.now(), dir, code, signal })
  await writeFile(path.join(root, 'results.json'), JSON.stringify(batch, null, 2))
  assert.equal(await version(), batch.runtime)
  if (code !== 0) {
    process.exitCode = 1
    // Stop before new charges when the recovery path itself is unproven.
    if (
      !dir ||
      (name !== 'stability-run' && !(await readFile(path.join(dir, 'audit.json')).catch(() => null)))
    )
      break
  }
}
console.log('END', root, batch.runs)
