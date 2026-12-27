import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { finishVerification } from './verificationRetention.mts'
test('verification keeps recent completions and never prunes a running or unrelated job', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-verification-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const make = () => mkdtemp(path.join(root, 'merge-ui-'))
  const running = await make()
  const corrupt = await make()
  await writeFile(path.join(corrupt, '.neko-complete'), 'unknown')
  for (let i = 0; i < 6; i++) await finishVerification(await make(), 2, root)
  const left = await readdir(root)
  assert.equal(left.length, 4)
  assert.ok(left.includes(path.basename(running)) && left.includes(path.basename(corrupt)))
  await assert.rejects(finishVerification(root, 3, root))
})
