import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

test('no legacy code on a clean profile, immutable snapshot and strict invalid archive', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'neko-archive-lazy-'))
  const file = path.join(root, 'tasks.json')
  const loaded: string[] = []
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context)
      if (result.url.includes('/src/legacy/')) loaded.push(result.url)
      return result
    },
  })
  try {
    const { lazyArchive } = await import('../archiveAccess.mts')
    const empty = lazyArchive(file)
    const [tasks, counts] = await Promise.all([empty.list(), empty.stageCounts()])
    assert.deepEqual(tasks, [])
    assert.equal(counts.FAILED, 0)
    await assert.rejects(empty.get('none'), { status: 404 })
    assert.equal(loaded.length, 0)
    await writeFile(file, '[]')
    const current = lazyArchive(file)
    assert.deepEqual(await current.stageCounts(), counts)
    assert.ok(loaded.some((url) => url.endsWith('/legacy/tasks.mts') || url.endsWith('/legacy/tasks.mjs')))
    const [first, second] = await Promise.all([current.load(), current.load()])
    assert.equal(first, second)
    await writeFile(file, 'invalid')
    assert.deepEqual(await current.list(), [])
    await assert.rejects(lazyArchive(file).list(), /无法解析/)
  } finally {
    hook.deregister()
    await rm(root, { recursive: true, force: true })
  }
})
