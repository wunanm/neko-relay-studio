import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { assetBytes, dependencyCounts, desktopLimits, initialAssets, violations } from './check-budgets.mjs'
import { median, probeEnvironment } from './sample-desktop.mjs'

test('budgets / entry imports count once, lazy files only count when opened at startup', async (t) => {
  const web = await mkdtemp(path.join(tmpdir(), 'neko-assets-'))
  t.after(() => rm(web, { recursive: true, force: true }))
  await mkdir(path.join(web, 'assets'))
  const put = (file: string, text: string) => writeFile(path.join(web, file), text)
  await put(
    'index.html',
    '<link href="/assets/page.css" rel="stylesheet"><script type="module" src="/assets/start.js"></script><link rel="modulepreload" href="/assets/runtime.js">'
  )
  await put('assets/start.js', "import './runtime.js';import('./late.js')")
  await put('assets/runtime.js', "import './deep.js'")
  await put('assets/deep.js', 'console.log(42)')
  await put('assets/page.css', 'p{color:red}')
  await put('assets/late.js', '1234')
  const entries = await initialAssets(web)
  assert.deepEqual(entries, ['/assets/deep.js', '/assets/page.css', '/assets/runtime.js', '/assets/start.js'])
  const initial = await assetBytes(web, entries)
  const painted = await assetBytes(web, [...entries, ...entries, '/assets/late.js'])
  assert.equal(painted.jsBytes, initial.jsBytes + 4)
  assert.equal(painted.cssBytes, 12)
  await assert.rejects(assetBytes(web, ['/assets/../bad.js']))
  await assert.rejects(assetBytes(web, ['/assets/missing.js']))
  await put('index.html', '<script src="https://example.invalid/untracked.js"></script>')
  await assert.rejects(initialAssets(web))
})
test('budgets / missing, non-finite or oversized measurements block every target', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const limits = desktopLimits(platform)
    assert.deepEqual(violations(limits, limits), [])
    for (const [key, cap] of Object.entries(limits)) {
      for (const error of [null, undefined, NaN, Infinity, -1, 0, cap + 1]) {
        const issues = violations({ ...limits, [key]: error }, limits)
        assert.equal(issues.length, 1)
        assert.ok(issues[0].startsWith(key))
      }
    }
  }
  assert.throws(() => desktopLimits('other'))
})
test('budgets / dependency slots count per product, no double counting optional peers', () => {
  assert.deepEqual(
    dependencyCounts([
      { dependencies: { foo: '1' }, optionalDependencies: { foo: '1' }, peerDependencies: { bar: '1' } },
      { dependencies: { foo: '1' }, devDependencies: { baz: '1' } },
    ]),
    { runtimeDependencies: 3, devDependencies: 1 }
  )
})
test('budgets / application boot samples use a disposable profile and median', () => {
  const folder = path.join(tmpdir(), 'example-profile')
  const env = probeEnvironment(folder)
  assert.equal(env.HOME, folder)
  assert.equal(env.NEKO_HOME, path.join(folder, 'profile'))
  assert.equal(env.NEKO_SIMULATION, '1')
  assert.equal(env.NEKO_VERIFY_WINDOW, 'hidden')
  assert.ok(
    !Object.keys(env).some((k) => /TOKEN|PASSWORD|API_KEY|NODE_OPTIONS|ELECTRON_RUN_AS_NODE/i.test(k))
  )
  assert.equal(median([8000, 1024, 1500]), 1500)
  assert.throws(() => median([]))
  assert.throws(() => median([1234, null, 12]))
})
