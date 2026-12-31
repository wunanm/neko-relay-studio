import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { runtimeContent } from './runtimeFiles.mts'
import { createStage, retireStage } from './staging-cleanup.mts'

test('runtime / Windows and macOS main entry folds static modules and keeps the worker and lazy imports separate', async (t) => {
  const project = path.resolve(import.meta.dirname, '..')
  const stage = await createStage(project)
  t.after(async () => {
    await retireStage(project, stage)
  })
  const root = stage.dir
  const dist = path.join(root, '.dist-node')
  const desktop = path.join(dist, 'desktop')
  await mkdir(path.join(desktop, 'scripts'), { recursive: true })
  const main = 'desktop/main.mjs'
  const source = [
    "import { engine, lazy } from './engineHost.mjs'",
    "import inventory from './scripts/runtime-inventory.cjs'",
    'export { engine, inventory, lazy }',
  ].join('\n')
  await writeFile(path.join(dist, main), source)
  const host = path.join(desktop, 'engineHost.mjs')
  const hostCode = [
    "export const engine = new URL('./engineProcess.mjs', import.meta.url).href",
    "export const lazy = () => import('./startupProbe.mjs')",
  ].join('\n')
  await writeFile(host, hostCode)
  const inventory = path.join(desktop, 'scripts/runtime-inventory.cjs')
  await writeFile(inventory, 'module.exports = __filename')
  const probe = path.join(desktop, 'startupProbe.mjs')
  await writeFile(probe, 'export const state = "before"')

  const bytes = await runtimeContent(root, main)
  const windows = await runtimeContent(root, main, 'win32')
  const macOS = await runtimeContent(root, main, 'darwin')
  assert.doesNotMatch(macOS.toString(), /from\s*['"]\.\/engineHost\.mjs['"]/)
  assert.deepEqual(macOS, windows)
  assert.equal((await runtimeContent(root, main, 'linux')).toString(), source)
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    assert.equal(bytes.toString(), source)
    return
  }
  assert.doesNotMatch(bytes.toString(), /from\s*['"]\.\/engineHost\.mjs['"]/)
  await writeFile(probe, 'export const state = "after"')
  assert.deepEqual(await runtimeContent(root, main), bytes)
  await writeFile(host, hostCode.replace('engineProcess', 'changed'))
  assert.notDeepEqual(await runtimeContent(root, main), bytes)

  const output = path.join(desktop, 'packed.mjs')
  await writeFile(output, bytes)
  const bundled = await import(pathToFileURL(output).href)
  assert.equal(bundled.engine, pathToFileURL(path.join(desktop, 'engineProcess.mjs')).href)
  assert.equal(bundled.inventory, inventory)
  assert.equal((await bundled.lazy()).state, 'after')
})
