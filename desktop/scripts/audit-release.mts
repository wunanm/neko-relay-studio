// Reconcile independent, completed installer runs. The portable summary never
// includes paths, user settings, request IDs, prompts or task database contents.
import assert from 'node:assert/strict'
import path from 'node:path'
import { inventory } from './audit-installed.mts'
import { readFile, writeFile, realpath, readdir } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { parseManifest, checkSetup } from '../updates.mts'

const root = path.resolve(import.meta.dirname, '../..')
const { values, positionals: inputs } = parseArgs({
  allowPositionals: true,
  options: {
    dist: { type: 'string' },
    baseline: { type: 'string' },
    report: { type: 'string' },
  },
})
assert.ok(!values.dist || inputs.length === 3, '--dist requires the three installation directories')
const json = async (file: string) => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
// The archived 3.0 audit remains reproducible after a patch release.
const version =
  inputs.length || values.report ? (await json(path.join(root, 'desktop/package.json'))).version : '3.0.0'
const output = values.report
  ? path.resolve(values.report)
  : path.join(root, 'verification', `v${version.replaceAll('.', '')}-windows.json`)
const old = values.baseline ?? '2.6.2'
assert.ok(['2.6.2', '3.0.1', '3.6.0', '3.6.1'].includes(old))
type Install = { version: string; mode: string; sha256: string }
type ReleaseRun = {
  installs: Install[]
  localRequests: number
  catalogs: number
  screenshots: { name: string; width: number; height: number }[]
  steps: {
    phase: string
    version: string
    tasks: number
    ledger: number
    testReceipts: number
    fingerprint: string
    nativeFiles: number
    projectFiles: number
  }[]
}
const modes = ['fresh', 'adapter', 'upgrade']
async function collect(inputs: string[]) {
  const { verificationRoot } = await import('../../backend/scripts/verification-temp.mts')
  const base = await realpath(verificationRoot)
  const dist = values.dist ? await realpath(values.dist) : path.join(root, 'desktop/dist')
  const runs: Record<string, ReleaseRun> = {}
  let installer: ReturnType<typeof parseManifest> | undefined,
    runtime: Awaited<ReturnType<typeof inventory>> | undefined
  for (const [i, mode] of modes.entries()) {
    const folder = await realpath(inputs[i])
    assert.equal(path.dirname(folder), base)
    assert.match(path.basename(folder), new RegExp(`^win3-${mode}-[a-z0-9]{6}$`, 'i'))
    const app = path.join(folder, 'Neko Relay Studio/resources/app')
    const report = await json(path.join(folder, 'report.json'))
    assert.equal(report.mode, mode)
    assert.deepEqual(report.errors, [])
    const config = await json(path.join(app, 'desktop/release.json'))
    const release = parseManifest(await json(path.join(dist, 'latest.json')), config)
    assert.equal(release.version, version)
    if (mode === 'upgrade') {
      const source = process.env.NEKO_CHECK_BASELINE_DIR || path.join(root, 'desktop/dist')
      const original = path.resolve(source, `Neko-Relay-Studio-${old}-win-x64.exe`)
      const baseline = parseManifest(await json(`${original}.update.json`), config)
      assert.equal(baseline.version, old)
      assert.equal(baseline.sha256, report.releases[0].sha256)
      await checkSetup(original, baseline)
    }
    if (mode === 'fresh') {
      const setup = path.join(dist, release.name)
      assert.deepEqual(parseManifest(await json(`${setup}.update.json`), config), release)
      assert.equal((await readFile(`${setup}.sha256`, 'utf8')).trim().split(/\s+/)[0], release.sha256)
      await checkSetup(setup, release)
      installer = release
      runtime = await inventory(app)
    } else {
      assert.deepEqual(release, installer)
      if (mode === 'adapter') assert.deepEqual(await inventory(app), runtime)
    }
    const screenshots = []
    for (const file of (await readdir(folder)).filter((f) => f.endsWith('.png')).sort()) {
      assert.match(file, /^[a-z][\w-]+\.png$/)
      assert.notEqual(file, 'issue.png')
      const image = await readFile(path.join(folder, file))
      assert.equal(image.toString('ascii', 1, 4), 'PNG')
      screenshots.push({ name: file, width: image.readUInt32BE(16), height: image.readUInt32BE(20) })
    }
    runs[mode] = {
      installs: report.releases.map((r: Install) => ({ version: r.version, mode: r.mode, sha256: r.sha256 })),
      localRequests: report.calls,
      catalogs: report.catalogs,
      screenshots,
      steps: report.flow.map(
        ({
          phase,
          version,
          tasks,
          calls,
          tests,
          hash,
          nativeFiles,
          projectFiles,
        }: {
          phase: string
          version: string
          tasks: number
          calls: number
          tests: number
          hash: string
          nativeFiles: number
          projectFiles: number
        }) => ({
          phase,
          version,
          tasks,
          ledger: calls,
          testReceipts: tests,
          fingerprint: hash,
          nativeFiles,
          projectFiles,
        })
      ),
    }
  }
  assert(installer && runtime)
  return { platform: 'win32-x64', member: 'local fixture', profile: 'isolated', installer, runtime, runs }
}

function validate({ installer, runtime, runs }: Awaited<ReturnType<typeof collect>>) {
  assert.equal(installer.version, version)
  assert.equal(installer.platform, 'win32-x64')
  assert.match(installer.sha256, /^[0-9a-f]{64}$/)
  assert.match(runtime.treeSha256, /^[0-9a-f]{64}$/)
  assert.ok(runtime.traced > 0 && runtime.web > 0 && runtime.files > runtime.traced + runtime.web)
  for (const mode of modes) {
    const { installs, steps, screenshots, localRequests } = runs[mode]
    assert.equal(localRequests, mode === 'adapter' ? 0 : 1)
    assert.equal(runs[mode].catalogs, localRequests)
    assert.deepEqual(
      installs.map((r) => r.version),
      mode === 'upgrade' ? [old, version, old] : [version]
    )
    assert.equal(installs.find((r) => r.version === version)?.sha256, installer.sha256)
    assert.ok(installs.every((r) => r.mode === installer.mode))
    for (const s of steps) assert.match(s.fingerprint, /^[0-9a-f]{64}$/)
    const captures =
      mode === 'fresh'
        ? [
            'welcome',
            'connected',
            'connected-mobile',
            'draft',
            'candidate',
            'preview',
            'preview-mobile',
            'delivery',
            'delivery-mobile',
            'backup',
            'restart',
            'missing',
          ]
        : mode === 'adapter'
          ? [
              'report',
              'report-mobile',
              'cost-mobile',
              'pick-390',
              'check-390',
              'pick-820',
              'check-820',
              'pick-1440',
              'check-1440',
            ]
          : ['upgraded', 'restored', 'undone', 'rolled-back']
    for (const key of captures) {
      const [width, height] = /-(?:mobile|390)$/.test(key)
        ? [390, 844]
        : key.endsWith('-820')
          ? [820, 760]
          : [1440, 940]
      assert.ok(
        screenshots.some((s) => s.name === `${key}.png` && s.width === width && s.height === height),
        key
      )
    }
  }
  const shape = (run: ReleaseRun) => run.steps.map((s) => [s.phase, s.tasks, s.ledger, s.testReceipts])
  const { fresh, adapter, upgrade } = runs
  assert.deepEqual(shape(fresh), [
    ['delivered', 1, 1, 0],
    ['restarted', 1, 1, 0],
  ])
  assert.equal(fresh.steps[0].fingerprint, fresh.steps[1].fingerprint)
  assert.deepEqual(shape(adapter), [['retested', 1, 2, 2]])
  assert.deepEqual(shape(upgrade), [
    ['upgraded', 1, 1, 0],
    ['delivered', 2, 3, 1],
    ['restored', 1, 1, 0],
    ['undone', 2, 3, 1],
    ['rolled-back', 1, 1, 0],
  ])
  const [up, added, restored, undone, down] = upgrade.steps
  assert.deepEqual(upgrade.installs[0], upgrade.installs[2])
  assert.deepEqual(
    upgrade.steps.map((s) => s.version),
    [version, version, version, version, old]
  )
  assert.equal(up.fingerprint, restored.fingerprint)
  assert.equal(up.fingerprint, down.fingerprint)
  assert.equal(added.fingerprint, undone.fingerprint)
  assert.notEqual(up.fingerprint, added.fingerprint)
  assert.ok(added.nativeFiles > 1 && added.projectFiles >= 6)
}

assert.ok(
  !inputs.length || inputs.length === 3,
  'Expected three verification directories: fresh, adapter, upgrade'
)
const report = inputs.length ? await collect(inputs) : await json(output)
validate(report)
if (inputs.length)
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, values.report ? { flag: 'wx' } : undefined)
console.log(
  'PASS release manifest, application inventory and three isolated Windows runs',
  report.installer.sha256
)
