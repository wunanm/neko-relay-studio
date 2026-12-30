import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

test('member environment skips optional CLI probes, full discovery stays live', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neko-cli-discovery-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const previous = process.env
  const tool = (name: string) => path.join(root, process.platform === 'win32' ? `${name}.exe` : name)
  for (const name of ['agy', 'codex', 'claude']) await fs.writeFile(tool(name), '')
  process.env = {
    ...previous,
    NEKO_HOME: root,
    NEKO_AGY_PATH: tool('agy'),
    NEKO_GH_PATH: tool('gh'),
    LOCALAPPDATA: root,
    PATH: ['relative', root, root].join(path.delimiter),
  }
  t.mock.method(os, 'homedir', () => root)
  const stat = t.mock.method(fs, 'stat')
  syncBuiltinESMExports()
  t.after(() => {
    process.env = previous
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  const { memberCenter } = await import('../memberCenter.mts')
  const { agents } = await import('../../backend/src/orchestration/drivers/discovery.mts')
  const hub = memberCenter(root, { isEncryptionAvailable: () => false })
  const environment = async () => {
    const result = await hub.invoke({ action: 'environment' })
    assert.ok(result && 'codex' in result)
    return result
  }
  const probes = () => stat.mock.calls.map((call) => call.arguments[0])
  const first = await environment()
  assert.equal(first.codex, true)
  assert.equal(first.agy, true)
  assert.deepEqual(probes(), [tool('codex')])

  await fs.unlink(tool('codex'))
  stat.mock.resetCalls()
  assert.equal((await environment()).codex, false)
  assert.deepEqual(
    probes(),
    process.platform === 'win32' ? [tool('codex'), path.join(root, 'codex.cmd')] : [tool('codex')]
  )
  assert.deepEqual(await agents(), { codex: false, neko: true, desktop: false, others: ['claude'] })
  await fs.writeFile(tool('aider'), '')
  assert.deepEqual((await agents()).others, ['claude', 'aider'])
})
