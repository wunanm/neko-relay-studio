import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { preferenceKey } from '../../backend/src/orchestration/desktopPreferences.mts'

const src = new URL('../src/', import.meta.url)
test('appearance preferences accept known choices only and recover from a damaged value', async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('services/appearance.ts', src))],
    write: false,
    format: 'esm',
    bundle: true,
  })
  const { readAppearance, defaults } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
  )
  assert.equal(preferenceKey('neko:appearance'), true)
  assert.equal(preferenceKey('neko:appearance:unknown'), false)
  for (const bad of [
    '{',
    'null',
    '[]',
    '{"glass":"__proto__","accent":"constructor","contrast":1,"size":200,"reduce":"yes"}',
  ]) {
    assert.deepEqual(readAppearance(bad), defaults)
  }
  const custom = { glass: 'solid', accent: 'sky', contrast: true, reduce: true, size: 18 }
  assert.deepEqual(readAppearance(JSON.stringify(custom)), custom)
  assert.deepEqual(readAppearance(JSON.stringify({ ...custom, size: 14.5 })), { ...custom, size: 14 })
})

test('shared controls retain readable type, undimmed labels and themed menus', async () => {
  const files = await readdir(src, { recursive: true })
  for (const name of files.filter((f) => f.endsWith('.css') || f.endsWith('.tsx'))) {
    const css = await readFile(new URL(name.replaceAll('\\', '/'), src), 'utf8')
    if (name.endsWith('.tsx')) {
      assert.doesNotMatch(css, /fontSize:\s*(?:[1-9]|1[01])(?:\.\d+)?\s*[,}]/, name)
      continue
    }
    assert.doesNotMatch(css, /font(?:-size)?:\s*(?:[1-9]|1[01])(?:\.\d+)?px\b/, name)
    assert.doesNotMatch(css, /(?:button|option|select):disabled\s*\{[^{}]*opacity:\s*0\./, name)
    assert.doesNotMatch(css, /select[^{]*\{[^}]*\bappearance:\s*auto\b/, name)
    assert.doesNotMatch(css, /(?:^|[\s:])(?:linear|radial|conic)-gradient\(/i, name)
  }
})
