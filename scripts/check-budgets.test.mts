import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { assetBytes, dependencyCounts, desktopLimits, initialAssets, violations } from './check-budgets.mts'
import {
  launchMetrics,
  median,
  probeEnvironment,
  probeKeychainArgs,
  sampleDesktop,
} from './sample-desktop.mts'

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
  await put('assets/inbox.css', '.inbox{}')
  await put(
    'index.html',
    '<link rel="stylesheet" href="/assets/page.css"><script src="/assets/start.js"></script>' +
      '<link rel="preload" as="style" crossorigin href="/assets/inbox.css">' +
      '<link as="script" href="/assets/late.js" rel="preload">' +
      '<link rel="preload" as="image" href="/assets/icon.webp">'
  )
  const hinted = await initialAssets(web)
  assert.deepEqual(hinted, [...entries, '/assets/inbox.css', '/assets/late.js'].sort())
  assert.equal((await assetBytes(web, hinted)).cssBytes, 20)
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
test('budgets / every launch must fit the idle limit, even when the median passes', () => {
  const limits = desktopLimits('win32')
  const { idleKiB: cap } = limits
  const check = (values: number[]) =>
    violations(
      { ...limits, idleKiB: median(values) },
      limits,
      values.map((idleKiB) => ({ idleKiB }))
    )
  assert.deepEqual(check([cap, cap, cap]), [])
  assert.deepEqual(check([462800, 458140, 454480]), ['idleKiB[1] 462800 > 460800'])
  for (let i = 0; i < 3; i++) {
    const values = [cap - 1, cap, cap - 2]
    values[i] = cap + 1
    assert.deepEqual(check(values), [`idleKiB[${i + 1}] 460801 > 460800`])
  }
  assert.equal(check([cap + 1, cap + 2, cap + 3]).length, 3)
  assert.throws(() => check([cap, cap]), /三次/)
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

test('budgets / count the engine, GPU and every renderer in the same working set sample', async () => {
  const { workingSets } = await import('../desktop/startupProbe.mts')
  const row = (pid: number, type: string, workingSetSize: number) => ({
    pid,
    type,
    memory: { workingSetSize },
  })
  const rows = [
    row(1, 'Browser', 120),
    row(2, 'GPU', 80),
    row(3, 'Utility', 70),
    row(4, 'Utility', 30),
    row(5, 'Tab', 20),
    row(6, 'Tab', 10),
  ]
  const sample = workingSets(rows, 5, 3)
  assert.equal(sample.total, 330)
  assert.deepEqual(sample.byRole, { browser: 120, gpu: 80, engine: 70, renderer: 20, other: 40 })
  const external = { pid: 3, bytes: 70 * 1024 }
  const withoutEngine = rows.filter((r) => r.pid !== 3)
  assert.deepEqual(workingSets(withoutEngine, 5, 3, external), sample)
  assert.deepEqual(workingSets(rows, 5, 3, external), sample)
  assert.throws(() => workingSets(withoutEngine, 5, 3, { pid: 7, bytes: 71680 }))
  assert.throws(() => workingSets(withoutEngine, 5, 3, { pid: 3, bytes: 0 }))
  assert.throws(() => workingSets(withoutEngine, 5, 3, { pid: 3, bytes: NaN }))
  assert.throws(() => workingSets(rows, 7, 3), /渲染/)
  assert.throws(() => workingSets(rows, 5, 7), /引擎/)
  assert.throws(() => workingSets([...rows, row(7, 'Utility', NaN)], 5, 3))
})

test('budgets / separate GPU is opt-in and cannot affect the default startup sample', () => {
  const old = process.env.NEKO_SEPARATE_GPU
  process.env.NEKO_SEPARATE_GPU = '1'
  try {
    assert.equal(probeEnvironment(tmpdir()).NEKO_SEPARATE_GPU, undefined)
    const separate = probeEnvironment(tmpdir(), 'separate')
    assert.equal(separate.NEKO_SEPARATE_GPU, '1')
    assert.equal(separate.NEKO_HARDWARE_ACCELERATION, undefined)
    const accelerated = probeEnvironment(tmpdir(), 'accelerated')
    assert.equal(accelerated.NEKO_HARDWARE_ACCELERATION, '1')
    assert.equal(accelerated.NEKO_SEPARATE_GPU, undefined)
    assert.equal(probeEnvironment(tmpdir()).NEKO_HARDWARE_ACCELERATION, undefined)
  } finally {
    if (old === undefined) delete process.env.NEKO_SEPARATE_GPU
    else process.env.NEKO_SEPARATE_GPU = old
  }
})

test('budgets / isolated startup never inherits a different Crashpad instance', () => {
  const key = 'CHROME_CRASHPAD_PIPE_NAME'
  const previous = process.env[key]
  try {
    process.env[key] = 'foreign-pipe'
    assert.equal(probeEnvironment(tmpdir())[key], undefined)
    assert.equal(process.env[key], 'foreign-pipe')
  } finally {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
})

const parts = { browser: 5, engine: 3, gpu: 0, other: 0, renderer: 2 }
const milestones = { ready: 1, maintenance: 0, window: 2, engine: 3, loaded: 4 }
function measurement(overrides: object) {
  return JSON.stringify({
    samples: [10, 10, 10, 10, 10],
    pssSamplesKiB: [10, 10, 10, 10, 10],
    workingSetsKiB: Array(5).fill(parts),
    milestonesMs: milestones,
    assets: ['/assets/main.js'],
    version: 'fixture',
    ...overrides,
  })
}
function startupFixture(overrides: object, channel = '') {
  const fixture = `
    const channel = process.argv[1]
    const head = '[crashpad] '
    const tail = 'TransactNamedPipe: (0xE9)'
    const log = process.argv.find(s => s.startsWith('--log-file=')).slice('--log-file='.length)
    console.log('[neko-budget] interactive')
    if (channel === 'log') require('node:fs').writeFileSync(log, head + tail)
    else if (channel === 'separate') {
      process.stderr.write(head)
      require('node:fs').writeFileSync(log, tail)
      console.log(tail)
    } else if (channel) {
      process[channel].write(head)
      process[channel].write(tail + '\\n')
    }
    console.log('[neko-budget] measured ' + process.argv[2])
  `
  return sampleDesktop(process.execPath, 'fixture', ['-e', fixture, '--', channel, measurement(overrides)])
}

function checkMeasurement(overrides: object) {
  return launchMetrics(10, JSON.parse(measurement(overrides)))
}

test('budgets / detect Crashpad on each startup channel without combining unrelated fragments', async () => {
  assert.equal((await startupFixture({}, 'separate')).idleKiB, 10)
  for (const channel of ['stderr', 'log', 'stdout']) {
    await assert.rejects(startupFixture({}, channel), /Crashpad TransactNamedPipe \(0xE9\)/, channel)
  }
})

test('budgets / each process breakdown must be complete and match its own sample', async () => {
  await assert.rejects(startupFixture({ workingSetsKiB: undefined }), /进程/)
  assert.throws(() => checkMeasurement({ workingSetsKiB: Array(4).fill(parts) }), /进程/)
  for (const changed of [
    null,
    { ...parts, other: undefined },
    { ...parts, unknown: 0 },
    { ...parts, engine: 0, gpu: 3 },
    { ...parts, browser: 0, gpu: 5 },
    { ...parts, renderer: 0, gpu: 2 },
    { ...parts, other: -1, gpu: 1 },
    { ...parts, gpu: 0.5, other: 0.5 },
    { ...parts, gpu: 1 },
  ]) {
    const workingSetsKiB = [parts, parts, parts, parts, changed]
    assert.throws(() => checkMeasurement({ workingSetsKiB }), /进程/, JSON.stringify(changed))
  }
})

test('budgets / readiness and maintenance can overlap but must finish before the window', async () => {
  await assert.rejects(startupFixture({ milestonesMs: null }), /启动阶段/)
  const readyFirst = { ...milestones, ready: 0, maintenance: 2, engine: 2 }
  assert.equal(checkMeasurement({ milestonesMs: readyFirst }).idleKiB, 10)
  for (const milestonesMs of [
    { ...milestones, ready: undefined },
    { ...milestones, ready: 3 },
    { ...milestones, maintenance: 3 },
    { ...milestones, maintenance: -1 },
    { ...milestones, window: 1.5 },
    { ...milestones, engine: 1 },
    { ...milestones, loaded: 2 },
    { ...milestones, loaded: 11 },
  ]) {
    assert.throws(() => checkMeasurement({ milestonesMs }), /启动阶段/, JSON.stringify(milestonesMs))
  }
})

test('budgets / new modules are capped and retired paths get no transferable waiver', async (t) => {
  const { sourceBudgets, moduleLimit } = await import('./source-budgets.mts')
  const fs = await import('node:fs/promises')
  const os = await import('node:os')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'neko-modules-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const dir of ['backend/src', 'frontend/src', 'desktop', 'packages/protocol'])
    await fs.mkdir(path.join(root, dir), { recursive: true })
  const file = 'frontend/src/AppShell.tsx'
  assert.equal(moduleLimit(file), 500)
  await fs.writeFile(path.join(root, file), 'export {}\r\n'.repeat(500))
  assert.deepEqual((await sourceBudgets(root)).over, [])
  await fs.appendFile(path.join(root, file), 'export {}')
  assert.deepEqual((await sourceBudgets(root)).over, [`${file} 501 > 500`])
})

test('budgets / a simulated macOS startup does not open the login keychain', () => {
  assert.deepEqual(probeKeychainArgs('darwin'), ['--use-mock-keychain'])
  for (const platform of ['linux', 'win32']) assert.deepEqual(probeKeychainArgs(platform), [])
})
